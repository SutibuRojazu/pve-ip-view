/*
 * pve-ip-view: live "IP Addresses" panel for the Proxmox VE web UI.
 *
 * Adds Datacenter -> IP Addresses, a grid of every guest's IP addresses that
 * refreshes on a timer. VM addresses come from the QEMU guest agent; container
 * addresses come from the LXC interfaces endpoint. All calls go through the
 * logged-in user's own API session, so normal PVE permissions apply.
 *
 * Unofficial add-on: Proxmox has no UI plugin API. Installed by install.sh.
 */
(function () {

    const ITEM_ID = 'ipaddresses';
    const VIRTUAL_IFACE_RE =
        /^(lo|docker|br-|veth|cali|flannel|cni|vxlan|tunl|kube|cilium|lxc|virbr|vnet|tap|tun|weave|genev|nodelocaldns|antrea|ovs-|dummy)/;
    const CONFIG_TTL_MS = 60000;
    const MAX_PARALLEL = 8;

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
        const family = ip.includes(':') ? 'IPv6' : 'IPv4';
        return { ip, prefix: pfx, family, cidr: pfx !== undefined ? `${ip}/${pfx}` : ip };
    }

    const isLinkLocal = (ip) => /^fe80:/i.test(ip) || /^169\.254\./.test(ip);
    const isLoopback = (ip) => ip === '::1' || /^127\./.test(ip);

    // Sortable key for IPv4/IPv6 so the IP column sorts numerically.
    function ipSortKey(ip) {
        if (!ip) {
            return 'z';
        }
        if (!ip.includes(':')) {
            return '4' + ip.split('.').map((o) => o.padStart(3, '0')).join('.');
        }
        let [head, tail] = ip.split('::');
        let h = head ? head.split(':') : [];
        let t = tail !== undefined && tail ? tail.split(':') : [];
        let fill = tail !== undefined ? new Array(8 - h.length - t.length).fill('0') : [];
        return '6' + [...h, ...fill, ...t].map((g) => g.padStart(4, '0')).join(':').toLowerCase();
    }

    Ext.define('PVEIPView.Model', {
        extend: 'Ext.data.Model',
        idProperty: 'key',
        fields: [
            'key', 'vmid', 'name', 'type', 'node', 'status', 'iface', 'mac', 'bridge',
            'vlan', 'ip', 'prefix', 'cidr', 'family', 'source', 'note',
            { name: 'dup', type: 'boolean' },
            { name: 'ipsort', calculate: (d) => ipSortKey(d.ip) },
        ],
    });

    Ext.define('PVEIPView.Panel', {
        extend: 'Ext.grid.Panel',
        xtype: 'pveIpAddressView',

        stateful: true,
        stateId: 'grid-pve-ip-view',
        emptyText: gettext('No guests found'),
        viewConfig: {
            stripeRows: true,
            getRowClass: (rec) => (rec.get('status') !== 'running' ? 'pve-ipview-stopped' : ''),
        },

        settings: {
            interval: 5,
            showIPv6: true,
            showLinkLocal: false,
            showStopped: false,
            hideVirtual: true,
        },

        initComponent: function () {
            const me = this;
            me.configCache = {}; // `${node}/${type}/${vmid}` -> { at, data }
            me.lastStatus = {}; // key -> status, to refresh config on transitions

            try {
                Object.assign(me.settings, JSON.parse(localStorage.getItem('pve-ip-view') || '{}'));
            } catch (_e) {
                // storage unavailable: keep defaults
            }

            me.store = Ext.create('Ext.data.Store', {
                model: 'PVEIPView.Model',
                sorters: [{ property: 'vmid', direction: 'ASC' }, { property: 'ipsort' }],
            });

            const toggle = (key, label) => ({
                xtype: 'checkbox',
                boxLabel: label,
                checked: me.settings[key],
                margin: '0 8 0 0',
                listeners: {
                    change: (_cb, value) => {
                        me.settings[key] = value;
                        me.saveSettings();
                        me.applyRows();
                    },
                },
            });

            me.tbar = [
                {
                    xtype: 'textfield',
                    itemId: 'search',
                    emptyText: gettext('Search IP, name, MAC, VMID...'),
                    width: 240,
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
                toggle('showIPv6', 'IPv6'),
                toggle('showLinkLocal', gettext('Link-local')),
                toggle('hideVirtual', gettext('Hide docker/k8s/veth')),
                toggle('showStopped', gettext('Show stopped')),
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

            const enc = (v) => Ext.htmlEncode(v ?? '');
            me.columns = [
                {
                    header: '',
                    dataIndex: 'status',
                    width: 38,
                    sortable: true,
                    renderer: (v, meta) => {
                        meta.tdAttr = `data-qtip="${enc(v)}"`;
                        return v === 'running'
                            ? '<i class="fa fa-play-circle good"></i>'
                            : '<i class="fa fa-stop-circle faded"></i>';
                    },
                },
                { header: 'ID', dataIndex: 'vmid', width: 70 },
                { header: gettext('Name'), dataIndex: 'name', flex: 1, minWidth: 140, renderer: enc },
                {
                    header: gettext('Type'),
                    dataIndex: 'type',
                    width: 60,
                    renderer: (v) =>
                        v === 'lxc' ? '<i class="fa fa-cube"></i> CT' : '<i class="fa fa-desktop"></i> VM',
                },
                { header: gettext('Node'), dataIndex: 'node', width: 100, renderer: enc },
                {
                    header: gettext('IP Address'),
                    dataIndex: 'cidr',
                    width: 230,
                    sorter: (a, b) => (a.get('ipsort') < b.get('ipsort') ? -1 : a.get('ipsort') > b.get('ipsort') ? 1 : 0),
                    renderer: (v, meta, rec) => {
                        if (!v) {
                            return `<span class="faded">${enc(rec.get('note') || '-')}</span>`;
                        }
                        if (rec.get('dup')) {
                            meta.tdAttr = `data-qtip="${gettext('Address is used by more than one guest')}"`;
                            return `<span style="color:#c0392b;font-weight:bold"><i class="fa fa-exclamation-triangle"></i> ${enc(v)}</span>`;
                        }
                        return `<span style="font-family:monospace">${enc(v)}</span>`;
                    },
                },
                { header: gettext('Family'), dataIndex: 'family', width: 65 },
                { header: gettext('Interface'), dataIndex: 'iface', width: 100, renderer: enc },
                {
                    header: 'MAC',
                    dataIndex: 'mac',
                    width: 165,
                    renderer: (v) => `<span style="font-family:monospace">${enc(v)}</span>`,
                },
                {
                    header: gettext('Bridge'),
                    dataIndex: 'bridge',
                    width: 140,
                    renderer: (v, _m, rec) => enc(v) + (rec.get('vlan') ? ` <span class="faded">(VLAN ${enc(rec.get('vlan'))})</span>` : ''),
                },
                {
                    header: gettext('Source'),
                    dataIndex: 'source',
                    width: 90,
                    renderer: (v, meta, rec) => {
                        if (rec.get('note') && rec.get('cidr')) {
                            meta.tdAttr = `data-qtip="${enc(rec.get('note'))}"`;
                        }
                        return enc(v);
                    },
                },
            ];

            me.listeners = {
                itemdblclick: (_view, rec) => {
                    me.workspace?.selectById?.(`${rec.get('type')}/${rec.get('vmid')}`);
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
                localStorage.setItem('pve-ip-view', JSON.stringify(this.settings));
            } catch (_e) {
                // ignore
            }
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

        // Configured NICs from the guest config, keyed by lower-case MAC.
        configuredNics: function (type, conf) {
            const nics = {};
            for (const [key, value] of Object.entries(conf || {})) {
                if (!/^net\d+$/.test(key)) {
                    continue;
                }
                const p = type === 'lxc' ? PVE.Parser.parseLxcNetwork(value) : PVE.Parser.parseQemuNetwork(key, value);
                if (!p) {
                    continue;
                }
                const mac = (type === 'lxc' ? p.hwaddr : p.macaddr || '').toLowerCase();
                nics[mac || key] = {
                    key,
                    mac,
                    bridge: p.bridge,
                    vlan: p.tag,
                    name: type === 'lxc' ? p.name : key,
                    ip: p.ip,
                    ip6: p.ip6,
                };
            }
            return nics;
        },

        collect: async function () {
            const me = this;
            const guests = (await api('/cluster/resources?type=vm')) || [];
            const rows = [];
            const jobs = [];

            for (const g of guests) {
                if (g.template) {
                    continue;
                }
                const gk = `${g.type}/${g.vmid}`;
                const transitioned = me.lastStatus[gk] !== undefined && me.lastStatus[gk] !== g.status;
                me.lastStatus[gk] = g.status;

                jobs.push(async () => {
                    const conf = await me.getConfig(g, transitioned);
                    const nics = me.configuredNics(g.type, conf);
                    const base = {
                        vmid: g.vmid,
                        name: g.name || conf.name || conf.hostname || '',
                        type: g.type,
                        node: g.node,
                        status: g.status,
                    };
                    const found = [];
                    let note = '';

                    if (g.status === 'running' && g.type === 'lxc') {
                        try {
                            const ifs = (await api(`/nodes/${g.node}/lxc/${g.vmid}/interfaces`)) || [];
                            for (const i of ifs) {
                                const addrs = [];
                                for (const v of [i.inet, i.inet6]) {
                                    if (Array.isArray(v)) {
                                        addrs.push(...v);
                                    } else if (v) {
                                        addrs.push(...String(v).split(/[\s,]+/));
                                    }
                                }
                                found.push({ iface: i.name, mac: (i.hwaddr || '').toLowerCase(), addrs: addrs.filter(Boolean).map((a) => splitCidr(a)) });
                            }
                        } catch (_e) {
                            note = gettext('Could not read container interfaces');
                        }
                    } else if (g.status === 'running' && g.type === 'qemu') {
                        const agentOn = conf.agent && /^(1|enabled=1)/.test(String(conf.agent));
                        if (!agentOn) {
                            note = gettext('No guest agent configured');
                        } else {
                            try {
                                const data = await api(`/nodes/${g.node}/qemu/${g.vmid}/agent/network-get-interfaces`);
                                const list = data?.result;
                                if (!Array.isArray(list)) {
                                    note = data?.result?.error?.desc || gettext('Guest agent returned no data');
                                } else {
                                    for (const n of list) {
                                        found.push({
                                            iface: n.name,
                                            mac: (n['hardware-address'] || '').toLowerCase(),
                                            addrs: (n['ip-addresses'] || []).map((a) => splitCidr(a['ip-address'], a.prefix)),
                                        });
                                    }
                                }
                            } catch (e) {
                                note = e?.status === 403 || /permission/i.test(e?.htmlStatus || '')
                                    ? gettext('No permission for guest agent')
                                    : gettext('Guest agent not running');
                            }
                        }
                    }

                    let emitted = 0;
                    for (const f of found) {
                        const cfg = nics[f.mac] || {};
                        for (const a of f.addrs) {
                            if (!a || isLoopback(a.ip)) {
                                continue;
                            }
                            rows.push({
                                ...base,
                                key: `${gk}|${f.iface}|${a.ip}`,
                                iface: f.iface,
                                mac: f.mac,
                                bridge: cfg.bridge || '',
                                vlan: cfg.vlan || '',
                                ...a,
                                virtual: VIRTUAL_IFACE_RE.test(f.iface || '') && !nics[f.mac],
                                source: g.type === 'lxc' ? 'lxc' : 'guest-agent',
                            });
                            emitted++;
                        }
                    }

                    // Stopped containers: show statically configured addresses.
                    if (g.status !== 'running' && g.type === 'lxc') {
                        for (const n of Object.values(nics)) {
                            for (const ip of [n.ip, n.ip6]) {
                                if (ip && ip !== 'dhcp' && ip !== 'auto' && ip !== 'manual') {
                                    const a = splitCidr(ip);
                                    rows.push({ ...base, key: `${gk}|${n.name}|${a.ip}`, iface: n.name, mac: n.mac, bridge: n.bridge || '', vlan: n.vlan || '', ...a, source: 'config' });
                                    emitted++;
                                }
                            }
                        }
                    }

                    // Guest with no address found: one placeholder row per configured NIC.
                    if (emitted === 0) {
                        const list = Object.values(nics);
                        if (!note) {
                            note = g.status === 'running' ? gettext('No address reported') : gettext('Stopped');
                        }
                        (list.length ? list : [{}]).forEach((n, idx) =>
                            rows.push({ ...base, key: `${gk}|none|${idx}`, iface: n.name || '', mac: n.mac || '', bridge: n.bridge || '', vlan: n.vlan || '', source: '', note }),
                        );
                    } else if (note) {
                        rows.forEach((r) => {
                            if (r.vmid === g.vmid && r.type === g.type) {
                                r.note = note;
                            }
                        });
                    }
                });
            }

            await pool(jobs, MAX_PARALLEL);
            return rows;
        },

        applyRows: function () {
            const me = this;
            const s = me.settings;
            const rows = me.allRows.filter((r) => {
                if (!s.showStopped && r.status !== 'running') {
                    return false;
                }
                if (r.ip) {
                    if (!s.showIPv6 && r.family === 'IPv6') {
                        return false;
                    }
                    if (!s.showLinkLocal && isLinkLocal(r.ip)) {
                        return false;
                    }
                    if (s.hideVirtual && r.virtual) {
                        return false;
                    }
                }
                return true;
            });

            // Duplicate detection: same IP on more than one guest (running only).
            const owners = {};
            for (const r of rows) {
                if (r.ip && r.status === 'running' && !isLinkLocal(r.ip)) {
                    (owners[r.ip] = owners[r.ip] || new Set()).add(`${r.type}/${r.vmid}`);
                }
            }
            rows.forEach((r) => {
                r.dup = !!(r.ip && owners[r.ip] && owners[r.ip].size > 1);
            });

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
                    rec.set(r, { dirty: false });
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

            const ips = rows.filter((r) => r.ip).length;
            const running = new Set(rows.filter((r) => r.status === 'running').map((r) => `${r.type}/${r.vmid}`)).size;
            const dups = Object.values(owners).filter((o) => o.size > 1).length;
            const time = new Date().toLocaleTimeString();
            let text = `${running} running &middot; ${ips} addresses`;
            if (dups) {
                text += ` &middot; <span style="color:#c0392b"><i class="fa fa-exclamation-triangle"></i> ${dups} duplicate</span>`;
            }
            if (me.lastError) {
                text += ` &middot; <span style="color:#c0392b">${Ext.htmlEncode(me.lastError)}</span>`;
            }
            me.down('#summary').setText(`${text} &middot; ${time}`);
        },

        applyFilter: function () {
            const me = this;
            const q = (me.down('#search')?.getValue() || '').trim().toLowerCase();
            const store = me.store;
            store.clearFilter(!!q);
            if (q) {
                store.filterBy((rec) =>
                    ['vmid', 'name', 'node', 'cidr', 'mac', 'iface', 'bridge', 'note'].some((f) =>
                        String(rec.get(f) ?? '').toLowerCase().includes(q),
                    ),
                );
            }
        },
    });

    // Insert the panel into Datacenter's menu, right after the SDN section.
    // Wrap the base config panel's initComponent (runs after PVE.dc.Config has
    // built its item list, before the menu tree is created).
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
                    if (idx === -1) {
                        idx = me.items.findIndex((i) => i.itemId === 'support');
                    }
                    const entry = {
                        xtype: 'pveIpAddressView',
                        title: gettext('IP Addresses'),
                        iconCls: 'fa fa-map-marker',
                        itemId: ITEM_ID,
                    };
                    if (idx === -1) {
                        me.items.push(entry);
                    } else {
                        me.items.splice(me.items[idx].itemId === 'support' ? idx : idx + 1, 0, entry);
                    }
                }
            }
            return origInit.apply(this, arguments);
    };

    Ext.util.CSS.createStyleSheet('.pve-ipview-stopped .x-grid-cell { opacity: 0.55; }', 'pve-ip-view-css');
})();
