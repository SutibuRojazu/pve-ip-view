/*
 * pve-ip-view: live "All Interfaces" panel for the Proxmox VE web UI.
 *
 * Adds Datacenter -> All Interfaces: one row per guest network interface, with
 * IPv4, IPv6 and container-runtime (Docker/K8s/vEth) addresses in separate
 * columns, refreshed on a timer.
 *
 * Sources:
 *   - VMs: QEMU guest agent (network-get-interfaces)
 *   - Containers: LXC interfaces endpoint
 *   - SDN: built-in PVE IPAM allocations (/cluster/sdn/ipams/pve/status),
 *     used to fill in agent-less/stopped SDN guests, flag guests whose reported
 *     address differs from their IPAM allocation, and list gateways/reservations.
 *
 * All calls use the logged-in user's API session, so normal PVE permissions
 * apply. Unofficial add-on: Proxmox has no UI plugin API. Installed by install.sh.
 */
(function () {
    const ITEM_ID = 'ipaddresses';
    const VERSION = '1.1.11';
    const VIRTUAL_IFACE_RE =
        /^(docker|br-|veth|cali|flannel|cni|vxlan|tunl|kube|cilium|lxc|virbr|vnet|tap|tun|weave|genev|nodelocaldns|antrea|ovs-|dummy|sobridge)/;
    const CONFIG_TTL_MS = 60000;
    const MAX_PARALLEL = 8;
    const SETTINGS_KEY = 'pve-ip-view-v2';

    const api = (url, method = 'GET') =>
        Proxmox.Async.api2({ url, method }).then((r) => r?.result?.data);

    // Run async jobs with a concurrency limit.
    async function pool(jobs, limit) {
        let i = 0;
        const worker = async () => {
            while (i < jobs.length) {
                const job = jobs[i++];
                await job().catch(() => undefined);
            }
        };
        await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, worker));
    }

    function splitCidr(addr, prefix) {
        if (!addr) {
            return null;
        }
        let [ip, pfx] = String(addr).trim().split('/');
        if (pfx === undefined && prefix !== undefined && prefix !== null) {
            pfx = String(prefix);
        }
        const family = ip.includes(':') ? 6 : 4;
        return { ip, family, cidr: pfx !== undefined ? `${ip}/${pfx}` : ip };
    }

    const isLinkLocal = (ip) => /^fe80:/i.test(ip) || /^169\.254\./.test(ip);
    const isLoopback = (ip) => ip === '::1' || /^127\./.test(ip);
    const isNullMac = (mac) => !mac || /^0{1,2}(:0{1,2}){5}$/.test(mac);
    // Locally administered (randomly generated) MAC: bit 1 of the first octet.
    // Docker/Podman bridges, veth pairs and CNI interfaces use these; Proxmox
    // NICs (BC:24:11) and physical/passthrough NICs use vendor (global) MACs.
    const isLocalMac = (mac) => /^[0-9a-f]{2}:/i.test(mac || '') && (parseInt(mac.slice(0, 2), 16) & 0x02) !== 0;

    // Sortable key for IPv4/IPv6 so address columns sort numerically.
    function ipSortKey(ip) {
        if (!ip) {
            return 'z';
        }
        if (!ip.includes(':')) {
            return '4' + ip.split('.').map((o) => o.padStart(3, '0')).join('.');
        }
        let [head, tail] = ip.split('::');
        let h = head ? head.split(':') : [];
        let t = tail ? tail.split(':') : [];
        let fill = tail !== undefined ? new Array(Math.max(0, 8 - h.length - t.length)).fill('0') : [];
        return '6' + [...h, ...fill, ...t].map((g) => g.padStart(4, '0')).join(':').toLowerCase();
    }

    const firstKey = (list) => ipSortKey((list || [])[0]?.ip);
    const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

    Ext.define('PVEIPView.Model', {
        extend: 'Ext.data.Model',
        idProperty: 'key',
        fields: [
            'key', 'kind', 'vmid', 'name', 'type', 'node', 'status', 'iface', 'mac',
            'bridge', 'vlan', 'note', 'warn', 'sources', 'reportedBy',
            { name: 'stale', type: 'boolean' },
            { name: 'noNics', type: 'boolean' },
            { name: 'reported', type: 'boolean' },
            { name: 'ipv4', type: 'auto' },
            { name: 'ipv6', type: 'auto' },
            { name: 'virt', type: 'auto' },
            { name: 'sort4', calculate: (d) => firstKey(d.ipv4) },
            { name: 'sort6', calculate: (d) => firstKey(d.ipv6) },
        ],
    });

    Ext.define('PVEIPView.Panel', {
        extend: 'Ext.grid.Panel',
        xtype: 'pveIpAddressView',

        emptyText: gettext('No guests found'),
        viewConfig: {
            stripeRows: true,
            getRowClass: (rec) =>
                rec.get('kind') === 'guest' && rec.get('status') !== 'running' ? 'pve-ipview-stopped' : '',
        },

        initComponent: function () {
            const me = this;
            me.settings = {
                interval: 5,
                showIPv6: false,
                showVirtual: false,
                showNode: false,
                showLinkLocal: false,
                showStopped: false,
            };
            me.configCache = {}; // `${node}/${type}/${vmid}` -> { at, data }
            me.lastStatus = {}; // `${type}/${vmid}` -> status, to refresh config on transitions

            try {
                const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
                // 1.1.0-1.1.4 saved "hide" toggles; convert them to "show".
                let migrated = false;
                for (const k of ['IPv6', 'Virtual', 'Node', 'LinkLocal', 'Stopped']) {
                    if (`hide${k}` in saved) {
                        saved[`show${k}`] = !saved[`hide${k}`];
                        delete saved[`hide${k}`];
                        migrated = true;
                    }
                }
                Object.assign(me.settings, saved);
                if (migrated) {
                    me.saveSettings();
                }
            } catch (_e) {
                // storage unavailable: keep defaults
            }

            me.store = Ext.create('Ext.data.Store', {
                model: 'PVEIPView.Model',
                sorters: [{ property: 'vmid', direction: 'ASC' }, { property: 'iface' }],
            });

            const toggle = (key, label, onChange) => ({
                xtype: 'checkbox',
                boxLabel: label,
                checked: me.settings[key],
                margin: '0 8 0 0',
                listeners: {
                    change: (_cb, value) => {
                        me.settings[key] = value;
                        me.saveSettings();
                        if (onChange) {
                            onChange(value);
                        }
                        me.applyRows();
                    },
                },
            });

            const tbarItems = [
                {
                    xtype: 'textfield',
                    itemId: 'search',
                    emptyText: gettext('Search IP, name, MAC, VMID...'),
                    width: 230,
                    triggers: {
                        clear: {
                            cls: 'pmx-clear-trigger',
                            handler: (field) => field.setValue(''),
                        },
                    },
                    listeners: {
                        change: { fn: () => me.applyFilter(), buffer: 200 },
                    },
                },
                toggle('showIPv6', gettext('Show IPv6'), (v) => me.down('#colIPv6').setHidden(!v)),
                toggle('showVirtual', gettext('Show Docker/K8s/vEth'), (v) => me.down('#colVirt').setHidden(!v)),
                toggle('showNode', gettext('Show Node'), (v) => me.down('#colNode').setHidden(!v)),
                toggle('showLinkLocal', gettext('Show Link-Local')),
                toggle('showStopped', gettext('Show Stopped')),
                '->',
                { xtype: 'tbtext', itemId: 'summary', text: '' },
                '-',
                {
                    xtype: 'combobox',
                    itemId: 'interval',
                    fieldLabel: gettext('Refresh'),
                    labelWidth: 50,
                    width: 125,
                    editable: false,
                    store: [[3, '3s'], [5, '5s'], [10, '10s'], [30, '30s'], [60, '60s'], [0, gettext('Off')]],
                    value: me.settings.interval,
                    listeners: {
                        change: (_c, value) => {
                            me.settings.interval = value;
                            me.saveSettings();
                            me.schedule(0);
                        },
                    },
                },
                {
                    xtype: 'button',
                    iconCls: 'fa fa-refresh',
                    tooltip: gettext('Refresh now'),
                    handler: () => me.schedule(0),
                },
            ];

            // Heading above the toolbar, then the toolbar itself.
            me.dockedItems = [
                {
                    // A toolbar so the active theme (light or dark) styles it.
                    xtype: 'toolbar',
                    dock: 'top',
                    items: [
                        {
                            xtype: 'tbtext',
                            html:
                                `<b>${gettext('All Interfaces')}</b>` +
                                `<span style="opacity:0.75"> &mdash; ${gettext('Every guest NIC, container/pod interface and SDN allocation across the datacenter.')}</span>`,
                        },
                        '->',
                        { xtype: 'tbtext', html: `<span style="opacity:0.6">pve-ip-view ${VERSION}</span>` },
                    ],
                },
                { xtype: 'toolbar', dock: 'top', items: tbarItems },
            ];

            const enc = (v) => Ext.htmlEncode(v ?? '');
            // Dimmed, italic explanatory text for cells that would otherwise be blank.
            const label = (meta, text, tip) => {
                if (tip) {
                    meta.tdAttr = `data-qtip="${enc(tip)}"`;
                }
                return `<span style="opacity:0.6;font-style:italic">${enc(text)}</span>`;
            };
            const isIpamRow = (rec) => rec.get('kind') === 'gateway' || rec.get('kind') === 'reserved' || rec.get('stale');
            const addrCell = (field) => (list, meta, rec) => {
                const shown = me.visibleAddrs(list);
                if (!shown.length) {
                    const dim = (text, tip) => label(meta, text, tip);
                    const fam = field === 'ipv4' ? 'IPv4' : 'IPv6';
                    if (field !== 'virt' && rec.get('reported')) {
                        if ((list || []).length) {
                            return dim(
                                gettext('Link-local only'),
                                Ext.String.format(gettext('Only link-local {0} addresses; tick Show Link-Local to see them.'), fam),
                            );
                        }
                        return dim(
                            gettext('None assigned'),
                            Ext.String.format(
                                gettext('The guest reports this interface, but it has no {0} address (for example a capture/monitoring interface, or not configured).'),
                                fam,
                            ),
                        );
                    }
                    if (field === 'virt') {
                        return '';
                    }
                    if (isIpamRow(rec)) {
                        return dim(
                            gettext('None in IPAM'),
                            Ext.String.format(gettext('The SDN IPAM entry for this row has no {0} address.'), fam),
                        );
                    }
                    if (rec.get('noNics')) {
                        return field === 'ipv4' ? dim(rec.get('note') || gettext('No NICs configured')) : dim('n/a');
                    }
                    if (field === 'ipv4' && rec.get('note')) {
                        return dim(rec.get('note'));
                    }
                    if (field === 'ipv6' && rec.get('note')) {
                        return dim(`${gettext('Unknown')} (${gettext('hover for details')})`, rec.get('note'));
                    }
                    return dim(gettext('Unknown'));
                }
                const tips = [];
                const html = shown.map((a) => {
                    const label = field === 'virt' ? `${enc(a.cidr)} <span style="opacity:0.6">(${enc(a.iface)})</span>` : enc(a.cidr);
                    if (a.dup) {
                        tips.push(`${a.ip}: ${gettext('used by more than one guest')}`);
                        return `<span style="color:#c0392b;font-weight:bold"><i class="fa fa-exclamation-triangle"></i> ${label}</span>`;
                    }
                    if (a.mismatch) {
                        tips.push(`${a.ip}: ${gettext('allocated in SDN IPAM but not reported by the guest')}`);
                        return `<span style="color:#d68910;font-weight:bold"><i class="fa fa-exclamation-circle"></i> ${label}</span>`;
                    }
                    return `<span style="font-family:monospace">${label}</span>`;
                });
                if (tips.length) {
                    meta.tdAttr = `data-qtip="${enc(tips.join('<br>'))}"`;
                }
                return html.join('<br>');
            };
            const addrSorter = (sortField) => (a, b) => cmp(a.get(sortField), b.get(sortField));

            me.columns = [
                {
                    header: '',
                    dataIndex: 'status',
                    width: 38,
                    renderer: (v, meta, rec) => {
                        const kind = rec.get('kind');
                        if (kind === 'gateway') {
                            meta.tdAttr = 'data-qtip="SDN gateway"';
                            return '<i class="fa fa-road"></i>';
                        }
                        if (kind === 'reserved') {
                            meta.tdAttr = 'data-qtip="SDN IPAM reservation"';
                            return '<i class="fa fa-bookmark-o"></i>';
                        }
                        meta.tdAttr = `data-qtip="${enc(v)}"`;
                        return v === 'running'
                            ? '<i class="fa fa-play-circle good"></i>'
                            : '<i class="fa fa-stop-circle faded"></i>';
                    },
                },
                {
                    header: 'ID',
                    dataIndex: 'vmid',
                    width: 70,
                    renderer: (v, meta, rec) => {
                        if (v !== '' && v !== undefined && v !== null) {
                            return enc(v);
                        }
                        return label(
                            meta,
                            '\u2014',
                            rec.get('kind') === 'gateway'
                                ? gettext('SDN gateways have no VMID.')
                                : gettext('This SDN IPAM entry is not attached to a guest.'),
                        );
                    },
                },
                {
                    header: gettext('Name'),
                    dataIndex: 'name',
                    width: 200,
                    renderer: (v, meta, rec) => {
                        if (rec.get('warn')) {
                            meta.tdAttr = `data-qtip="${enc(rec.get('warn'))}"`;
                            return `${enc(v)} <i class="fa fa-exclamation-circle" style="color:#d68910"></i>`;
                        }
                        return enc(v);
                    },
                },
                {
                    header: 'IPv4',
                    dataIndex: 'ipv4',
                    width: 200,
                    sorter: addrSorter('sort4'),
                    renderer: addrCell('ipv4'),
                },
                {
                    header: 'IPv6',
                    itemId: 'colIPv6',
                    dataIndex: 'ipv6',
                    width: 280,
                    hidden: !me.settings.showIPv6,
                    hideable: false,
                    sorter: addrSorter('sort6'),
                    renderer: addrCell('ipv6'),
                },
                {
                    header: 'Docker/K8s/vEth',
                    itemId: 'colVirt',
                    tooltip: gettext('Container-runtime interfaces inside the guest (Docker, Kubernetes CNI, and the veth pairs they create). Empty for guests that don\'t run containers. A Proxmox container\'s own NIC (eth0) is shown in the IPv4/IPv6 columns, not here.'),
                    dataIndex: 'virt',
                    width: 230,
                    hidden: !me.settings.showVirtual,
                    hideable: false,
                    sortable: false,
                    renderer: addrCell('virt'),
                },
                {
                    header: gettext('Node'),
                    itemId: 'colNode',
                    dataIndex: 'node',
                    width: 90,
                    hidden: !me.settings.showNode,
                    hideable: false,
                    renderer: (v, meta, rec) => {
                        if (v) {
                            return enc(v);
                        }
                        if (rec.get('kind') === 'gateway') {
                            return label(meta, gettext('All nodes'), gettext('SDN VNets and their gateways exist on every node.'));
                        }
                        return label(meta, 'n/a', gettext('This SDN IPAM entry is not attached to a guest, so it has no node.'));
                    },
                },
                {
                    header: gettext('Type'),
                    dataIndex: 'type',
                    width: 70,
                    renderer: (v) => {
                        switch (v) {
                            case 'lxc':
                                return '<i class="fa fa-cube"></i> CT';
                            case 'qemu':
                                return '<i class="fa fa-desktop"></i> VM';
                            case 'gateway':
                                return '<i class="fa fa-road"></i> GW';
                            default:
                                return '<i class="fa fa-bookmark-o"></i> IPAM';
                        }
                    },
                },
                {
                    header: gettext('Interface'),
                    dataIndex: 'iface',
                    width: 125,
                    renderer: (v, meta, rec) => {
                        if (v) {
                            return enc(v);
                        }
                        // Rows that aren't a guest NIC get a label instead of a blank.
                        let label;
                        let tip;
                        if (rec.get('kind') === 'gateway') {
                            label = gettext('SDN gateway');
                            tip = gettext('Gateway address of an SDN subnet; it lives on the VNet, not on a guest NIC.');
                        } else if (rec.get('kind') === 'reserved') {
                            label = gettext('IPAM reservation');
                            tip = gettext('SDN IPAM entry not attached to any existing guest.');
                        } else if (rec.get('stale')) {
                            label = gettext('No matching NIC');
                            tip = gettext('SDN IPAM recorded a MAC that none of this guest\'s NICs has anymore.');
                        } else {
                            label = gettext('No NICs configured');
                        }
                        if (tip) {
                            meta.tdAttr = `data-qtip="${enc(tip)}"`;
                        }
                        return `<span style="opacity:0.6;font-style:italic">${enc(label)}</span>`;
                    },
                },
                {
                    header: 'MAC',
                    dataIndex: 'mac',
                    width: 160,
                    renderer: (v, meta, rec) => {
                        if (v) {
                            return `<span style="font-family:monospace">${enc(v)}</span>`;
                        }
                        if (rec.get('kind') === 'gateway') {
                            return label(meta, 'n/a', gettext('The gateway address lives on the VNet bridge on each node, not on a guest NIC.'));
                        }
                        if (rec.get('kind') === 'reserved') {
                            return label(meta, gettext('None recorded'), gettext('This SDN IPAM entry has no MAC address.'));
                        }
                        if (rec.get('noNics')) {
                            return label(meta, 'n/a', gettext('This guest has no network interfaces.'));
                        }
                        return label(meta, gettext('Unknown'));
                    },
                },
                {
                    header: gettext('Bridge / VNet'),
                    dataIndex: 'bridge',
                    width: 140,
                    renderer: (v, meta, rec) => {
                        if (!v) {
                            if (rec.get('reported')) {
                                return label(
                                    meta,
                                    gettext('Not in VM config'),
                                    gettext('The guest reports this interface, but its MAC is not in the Proxmox config. Typical for PCI-passthrough/SR-IOV NICs, or a MAC changed inside the guest.'),
                                );
                            }
                            if (rec.get('noNics')) {
                                return label(meta, 'n/a', gettext('This guest has no network interfaces.'));
                            }
                            return label(meta, gettext('Unknown'));
                        }
                        return enc(v) + (rec.get('vlan') ? ` <span style="opacity:0.6">(VLAN ${enc(rec.get('vlan'))})</span>` : '');
                    },
                },
                {
                    header: gettext('Source'),
                    dataIndex: 'sources',
                    flex: 1,
                    minWidth: 150,
                    renderer: (v, meta, rec) => {
                        if (!v) {
                            return label(meta, gettext('Unavailable'), rec.get('note') || gettext('No data source for this row.'));
                        }
                        if (rec.get('note') && (rec.get('ipv4') || []).length) {
                            meta.tdAttr = `data-qtip="${enc(rec.get('note'))}"`;
                        }
                        return enc(v);
                    },
                },
            ];

            me.listeners = {
                itemdblclick: (_view, rec) => {
                    if (rec.get('vmid') && (rec.get('type') === 'qemu' || rec.get('type') === 'lxc')) {
                        me.workspace?.selectById?.(`${rec.get('type')}/${rec.get('vmid')}`);
                    }
                },
                activate: () => me.schedule(0),
                destroy: () => clearTimeout(me.timer),
            };

            me.callParent();
            me.allRows = [];
            me.schedule(0);
        },

        saveSettings: function () {
            try {
                localStorage.setItem(SETTINGS_KEY, JSON.stringify(this.settings));
            } catch (_e) {
                // ignore
            }
        },

        // Addresses of a cell after the link-local filter.
        visibleAddrs: function (list) {
            const s = this.settings;
            return (list || []).filter((a) => s.showLinkLocal || !isLinkLocal(a.ip));
        },

        schedule: function (delayMs) {
            const me = this;
            clearTimeout(me.timer);
            me.timer = setTimeout(() => me.poll(), delayMs);
        },

        poll: async function () {
            const me = this;
            if (me.destroyed || me.destroying) {
                return;
            }
            // Don't hammer the API when the panel isn't on screen.
            if (!me.isVisible(true)) {
                me.schedule(2000);
                return;
            }
            if (me.loading) {
                return;
            }
            me.loading = true;
            try {
                me.allRows = await me.collect();
                me.lastError = null;
            } catch (err) {
                me.lastError = err?.htmlStatus || err?.message || String(err);
            } finally {
                me.loading = false;
            }
            if (me.destroyed) {
                return;
            }
            me.applyRows();
            if (me.settings.interval > 0) {
                me.schedule(me.settings.interval * 1000);
            }
        },

        getConfig: async function (g, force) {
            const me = this;
            const k = `${g.node}/${g.type}/${g.vmid}`;
            const hit = me.configCache[k];
            if (!force && hit && Date.now() - hit.at < CONFIG_TTL_MS) {
                return hit.data;
            }
            const data = await api(`/nodes/${g.node}/${g.type}/${g.vmid}/config`).catch(() => hit?.data || {});
            me.configCache[k] = { at: Date.now(), data };
            return data;
        },

        // Configured NICs from the guest config, in netX order.
        configuredNics: function (type, conf) {
            const nics = [];
            for (const [key, value] of Object.entries(conf || {})) {
                if (!/^net\d+$/.test(key)) {
                    continue;
                }
                const p = type === 'lxc' ? PVE.Parser.parseLxcNetwork(value) : PVE.Parser.parseQemuNetwork(key, value);
                if (!p) {
                    continue;
                }
                nics.push({
                    key,
                    mac: ((type === 'lxc' ? p.hwaddr : p.macaddr) || '').toLowerCase(),
                    bridge: p.bridge || '',
                    vlan: p.tag || '',
                    name: type === 'lxc' ? p.name || key : key,
                    ip: p.ip,
                    ip6: p.ip6,
                });
            }
            return nics.sort((a, b) => parseInt(a.key.slice(3), 10) - parseInt(b.key.slice(3), 10));
        },

        // Interfaces + addresses reported by the running guest, or a reason why not.
        reported: async function (g, conf) {
            if (g.status !== 'running') {
                return { list: null, note: gettext('Stopped') };
            }
            if (g.type === 'lxc') {
                try {
                    const ifs = (await api(`/nodes/${g.node}/lxc/${g.vmid}/interfaces`)) || [];
                    return {
                        list: ifs.map((i) => {
                            const addrs = [];
                            for (const v of [i.inet, i.inet6]) {
                                if (Array.isArray(v)) {
                                    addrs.push(...v);
                                } else if (v) {
                                    addrs.push(...String(v).split(/[\s,]+/));
                                }
                            }
                            return {
                                iface: i.name,
                                mac: (i.hwaddr || '').toLowerCase(),
                                addrs: addrs.filter(Boolean).map((a) => splitCidr(a)),
                            };
                        }),
                        source: 'lxc',
                    };
                } catch (_e) {
                    return { list: null, note: gettext('Could not read container interfaces') };
                }
            }
            if (!(conf.agent && /^(1|enabled=1)/.test(String(conf.agent)))) {
                return { list: null, note: gettext('No guest agent configured') };
            }
            try {
                const data = await api(`/nodes/${g.node}/qemu/${g.vmid}/agent/network-get-interfaces`);
                const list = data?.result;
                if (!Array.isArray(list)) {
                    return { list: null, note: data?.result?.error?.desc || gettext('Guest agent returned no data') };
                }
                return {
                    list: list.map((n) => ({
                        iface: n.name,
                        mac: (n['hardware-address'] || '').toLowerCase(),
                        addrs: (n['ip-addresses'] || []).map((a) => splitCidr(a['ip-address'], a.prefix)),
                    })),
                    source: 'guest-agent',
                };
            } catch (e) {
                return {
                    list: null,
                    note:
                        e?.status === 403 || /permission/i.test(e?.htmlStatus || '')
                            ? gettext('No permission for guest agent')
                            : gettext('Guest agent not running'),
                };
            }
        },

        collect: async function () {
            const me = this;
            const [guests, ipam] = await Promise.all([
                api('/cluster/resources?type=vm').then((d) => d || []),
                // Only the built-in PVE IPAM supports this; other setups just return nothing.
                api('/cluster/sdn/ipams/pve/status').catch(() => []),
            ]);
            const rows = [];
            const guestByVmid = {};
            const jobs = [];

            for (const g of guests) {
                if (g.template) {
                    continue;
                }
                const gk = `${g.type}/${g.vmid}`;
                guestByVmid[g.vmid] = g;
                const transitioned = me.lastStatus[gk] !== undefined && me.lastStatus[gk] !== g.status;
                me.lastStatus[gk] = g.status;

                jobs.push(async () => {
                    const conf = await me.getConfig(g, transitioned);
                    const nics = me.configuredNics(g.type, conf);
                    const nicByMac = Object.fromEntries(nics.filter((n) => n.mac).map((n) => [n.mac, n]));
                    const base = {
                        kind: 'guest',
                        vmid: g.vmid,
                        name: g.name || conf.name || conf.hostname || '',
                        type: g.type,
                        node: g.node,
                        status: g.status,
                    };
                    const mine = [];
                    const virt = [];
                    const used = new Set();
                    const rep = await me.reported(g, conf);

                    for (const f of rep.list || []) {
                        const addrs = f.addrs.filter((a) => a && !isLoopback(a.ip));
                        const nic = nicByMac[f.mac];
                        if (!nic && (isNullMac(f.mac) || f.iface === 'lo')) {
                            continue;
                        }
                        if (!nic && (VIRTUAL_IFACE_RE.test(f.iface || '') || isLocalMac(f.mac))) {
                            addrs.forEach((a) => virt.push({ ...a, iface: f.iface }));
                            continue;
                        }
                        if (nic) {
                            used.add(nic.key);
                        }
                        mine.push({
                            ...base,
                            key: `${gk}|${f.iface}`,
                            iface: f.iface,
                            mac: f.mac,
                            bridge: nic?.bridge || '',
                            vlan: nic?.vlan || '',
                            ipv4: addrs.filter((a) => a.family === 4).map((a) => ({ ...a, src: [rep.source] })),
                            ipv6: addrs.filter((a) => a.family === 6).map((a) => ({ ...a, src: [rep.source] })),
                            reported: true,
                            reportedBy: rep.source,
                        });
                    }

                    // Configured NICs the guest didn't report (stopped, no agent, link down).
                    for (const n of nics) {
                        if (used.has(n.key)) {
                            continue;
                        }
                        const row = {
                            ...base,
                            key: `${gk}|${n.key}`,
                            iface: n.name,
                            mac: n.mac,
                            bridge: n.bridge,
                            vlan: n.vlan,
                            ipv4: [],
                            ipv6: [],
                            note: rep.list ? gettext('Not reported by guest') : rep.note,
                            reported: false,
                        };
                        // Stopped containers: statically configured addresses.
                        if (g.type === 'lxc' && g.status !== 'running') {
                            for (const ip of [n.ip, n.ip6]) {
                                if (ip && !['dhcp', 'auto', 'manual'].includes(ip)) {
                                    const a = splitCidr(ip);
                                    row[a.family === 4 ? 'ipv4' : 'ipv6'].push({ ...a, src: ['config'] });
                                }
                            }
                        }
                        mine.push(row);
                    }

                    if (!mine.length) {
                        mine.push({ ...base, key: `${gk}|none`, iface: '', mac: '', bridge: '', vlan: '', ipv4: [], ipv6: [], noNics: true, note: gettext('No NICs configured') });
                    }
                    mine[0].virt = virt;
                    if (rep.note && rep.list === null) {
                        mine.forEach((r) => {
                            if (!r.noNics) {
                                r.note = rep.note;
                            }
                        });
                    }
                    rows.push(...mine);
                });
            }

            await pool(jobs, MAX_PARALLEL);
            me.mergeIpam(ipam || [], rows, guestByVmid);

            for (const r of rows) {
                r.virt = r.virt || [];
                const src = new Set();
                if (r.reportedBy) {
                    src.add(r.reportedBy); // the guest reported this interface, even with no addresses
                }
                [...r.ipv4, ...r.ipv6].forEach((a) => a.src.forEach((s) => src.add(s)));
                r.sources = [...src].join(', ');
            }
            return rows;
        },

        // Merge SDN PVE IPAM allocations into the rows.
        mergeIpam: function (entries, rows, guestByVmid) {
            const byMac = {};
            rows.forEach((r) => {
                if (r.mac) {
                    byMac[r.mac] = r;
                }
            });

            for (const e of entries) {
                if (!e || !e.ip) {
                    continue;
                }
                const pfx = String(e.subnet || '').split('/')[1];
                const a = splitCidr(e.ip, pfx);
                const fam = a.family === 4 ? 'ipv4' : 'ipv6';
                const ipamAddr = { ...a, src: ['sdn-ipam'] };

                if (e.gateway) {
                    rows.push({
                        kind: 'gateway',
                        key: `gw|${e.vnet}|${e.ip}`,
                        vmid: '',
                        name: `${gettext('Gateway')} (${e.vnet})`,
                        type: 'gateway',
                        node: '',
                        status: '',
                        iface: '',
                        mac: '',
                        bridge: e.vnet,
                        vlan: '',
                        ipv4: fam === 'ipv4' ? [ipamAddr] : [],
                        ipv6: fam === 'ipv6' ? [ipamAddr] : [],
                        note: `${gettext('Zone')} ${e.zone}, ${e.subnet}`,
                    });
                    continue;
                }

                const mac = (e.mac || '').toLowerCase();
                const row = mac ? byMac[mac] : null;
                if (row) {
                    const existing = row[fam].find((x) => x.ip === a.ip);
                    if (existing) {
                        existing.src.push('sdn-ipam');
                    } else if (row.reported && row.status === 'running' && row[fam].length) {
                        // Guest reports other addresses in this family on this NIC.
                        row[fam].push({ ...ipamAddr, mismatch: true });
                        row.warn = `${gettext('SDN IPAM allocated')} ${a.ip} ${gettext('but the guest reports')} ${row[fam].filter((x) => !x.mismatch).map((x) => x.ip).join(', ')}`;
                    } else {
                        row[fam].push(ipamAddr);
                    }
                    continue;
                }

                const g = guestByVmid[e.vmid];
                if (g) {
                    // Allocation for a guest that has no NIC with this MAC anymore.
                    rows.push({
                        kind: 'guest',
                        key: `ipam|${e.ip}`,
                        vmid: g.vmid,
                        name: g.name || e.hostname || '',
                        type: g.type,
                        node: g.node,
                        status: g.status,
                        iface: '',
                        mac,
                        bridge: e.vnet,
                        vlan: '',
                        ipv4: fam === 'ipv4' ? [ipamAddr] : [],
                        ipv6: fam === 'ipv6' ? [ipamAddr] : [],
                        warn: gettext('Stale SDN IPAM entry: the guest has no NIC with this MAC'),
                        stale: true,
                    });
                    continue;
                }

                rows.push({
                    kind: 'reserved',
                    key: `ipam|${e.ip}`,
                    vmid: e.vmid || '',
                    name: e.hostname || gettext('Reserved'),
                    type: 'reserved',
                    node: '',
                    status: '',
                    iface: '',
                    mac,
                    bridge: e.vnet,
                    vlan: '',
                    ipv4: fam === 'ipv4' ? [ipamAddr] : [],
                    ipv6: fam === 'ipv6' ? [ipamAddr] : [],
                    warn: e.vmid ? gettext('SDN IPAM entry for a guest that no longer exists') : undefined,
                    note: `${gettext('Zone')} ${e.zone}, ${e.subnet}`,
                });
            }
        },

        applyRows: function () {
            const me = this;
            const s = me.settings;
            const rows = me.allRows.filter((r) => s.showStopped || r.kind !== 'guest' || r.status === 'running');

            // Duplicate detection: same address on more than one guest/gateway.
            // Container-runtime addresses are excluded (pod ranges overlap by design).
            const owners = {};
            for (const r of rows) {
                if (r.kind === 'guest' && r.status !== 'running') {
                    continue;
                }
                const owner = r.kind === 'guest' ? `${r.type}/${r.vmid}` : r.key;
                for (const a of [...r.ipv4, ...r.ipv6]) {
                    if (!a.mismatch && !isLinkLocal(a.ip)) {
                        (owners[a.ip] = owners[a.ip] || new Set()).add(owner);
                    }
                }
            }
            for (const r of rows) {
                for (const a of [...r.ipv4, ...r.ipv6]) {
                    a.dup = !!(owners[a.ip] && owners[a.ip].size > 1 && !a.mismatch);
                }
            }

            // Incremental update keeps scroll position and selection.
            const store = me.store;
            const incoming = new Map(rows.map((r) => [r.key, r]));
            store.clearFilter(true);
            store.beginUpdate();
            const toRemove = [];
            store.each((rec) => {
                const r = incoming.get(rec.getId());
                if (!r) {
                    toRemove.push(rec);
                } else {
                    rec.set({ warn: undefined, note: undefined, ...r }, { dirty: false });
                    incoming.delete(rec.getId());
                }
            });
            store.remove(toRemove);
            if (incoming.size) {
                store.add([...incoming.values()]);
            }
            store.endUpdate();
            store.sort();
            me.applyFilter();
            me.getView().refresh();

            const count = (fam) => rows.reduce((n, r) => n + me.visibleAddrs(r[fam]).length, 0);
            const running = new Set(rows.filter((r) => r.kind === 'guest' && r.status === 'running').map((r) => `${r.type}/${r.vmid}`)).size;
            const dups = Object.values(owners).filter((o) => o.size > 1).length;
            const warns = rows.filter((r) => r.warn).length;
            let text = `${running} running &middot; ${count('ipv4')} IPv4`;
            if (s.showIPv6) {
                text += ` &middot; ${count('ipv6')} IPv6`;
            }
            if (dups) {
                text += ` &middot; <span style="color:#c0392b"><i class="fa fa-exclamation-triangle"></i> ${dups} duplicate</span>`;
            }
            if (warns) {
                text += ` &middot; <span style="color:#d68910"><i class="fa fa-exclamation-circle"></i> ${warns} IPAM ${warns === 1 ? 'issue' : 'issues'}</span>`;
            }
            if (me.lastError) {
                text += ` &middot; <span style="color:#c0392b">${Ext.htmlEncode(me.lastError)}</span>`;
            }
            me.down('#summary').setText(`${text} &middot; ${new Date().toLocaleTimeString()}`);
        },

        applyFilter: function () {
            const me = this;
            const s = me.settings;
            const q = (me.down('#search')?.getValue() || '').trim().toLowerCase();
            const store = me.store;
            store.clearFilter(!!q);
            if (q) {
                store.filterBy((rec) => {
                    const addrs = [...(rec.get('ipv4') || []), ...(s.showIPv6 ? rec.get('ipv6') || [] : []), ...(s.showVirtual ? rec.get('virt') || [] : [])];
                    return (
                        addrs.some((a) => a.cidr.toLowerCase().includes(q)) ||
                        ['vmid', 'name', ...(s.showNode ? ['node'] : []), 'mac', 'iface', 'bridge', 'note', 'sources'].some((f) =>
                            String(rec.get(f) ?? '').toLowerCase().includes(q),
                        )
                    );
                });
            }
        },
    });

    // Insert the panel into Datacenter's menu, right after the SDN section.
    // Wraps the base config panel's initComponent, which runs after
    // PVE.dc.Config has built its item list and before the menu tree is created.
    const proto = PVE.panel.Config.prototype;
    const origInit = proto.initComponent;
    proto.initComponent = function () {
        const me = this;
        if (me.$className === 'PVE.dc.Config' && Array.isArray(me.items) && !me.items.some((i) => i.itemId === ITEM_ID)) {
            const caps = Ext.state.Manager.get('GuiCap') || {};
            if (caps.vms && caps.vms['VM.Audit']) {
                let idx = -1;
                me.items.forEach((item, i) => {
                    if (/^sdn/.test(item.itemId || '')) {
                        idx = i;
                    }
                });
                const entry = {
                    xtype: 'pveIpAddressView',
                    title: gettext('All Interfaces'),
                    iconCls: 'fa fa-map-marker',
                    itemId: ITEM_ID,
                };
                if (idx !== -1) {
                    me.items.splice(idx + 1, 0, entry);
                } else {
                    const support = me.items.findIndex((i) => i.itemId === 'support');
                    if (support === -1) {
                        me.items.push(entry);
                    } else {
                        me.items.splice(support, 0, entry);
                    }
                }
            }
        }
        return origInit.apply(this, arguments);
    };

    Ext.util.CSS.createStyleSheet('.pve-ipview-stopped .x-grid-cell { opacity: 0.55; }', 'pve-ip-view-css');
    window.PVEIPViewVersion = VERSION;
})();
