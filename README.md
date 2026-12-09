# pve-ip-view

A live **All Interfaces** view for the Proxmox VE web interface. It adds
**Datacenter → All Interfaces**, a table of every guest network interface
across the datacenter (its IPv4/IPv6 addresses, container and pod addresses,
MAC and bridge/VNet) that updates on its own as VMs and containers start,
stop or change address. It
also merges in allocations from Proxmox's built-in SDN IPAM.

![All Interfaces view](docs/screenshot.png)

*Screenshot uses sample data. The view sits in the Datacenter menu right below the SDN section (highlighted on the left). Show Docker/K8s/vEth is ticked to show container and pod addresses (172.x); only guests running Docker or Kubernetes have entries there, so most containers (`lxc` source) leave it empty. Also visible: SDN IPAM records (a gateway, a reservation, an IPAM/guest mismatch in orange), a duplicate IP in red, and explanatory labels where a value is missing.*

## Why

The built-in **Datacenter → SDN → IPAM** view only lists guests attached to
SDN VNets with DHCP. Guests on ordinary Linux bridges (`vmbr0` and so on),
which is how most clusters are set up, never show up there. pve-ip-view asks
each guest directly, so it covers every VM and container no matter how it's
networked. Where SDN IPAM is in use, its records fill the gaps and are checked
against what guests actually report.

## Features

- **One row per guest network interface**, with separate **IPv4**, **IPv6** and
  **Docker/K8s/vEth** address columns. An interface with several addresses
  lists them all in the same cell. Columns: ID, Name, IPv4, IPv6,
  Docker/K8s/vEth, Node, Type, Interface, MAC, Bridge/VNet, Source.
- Toolbar toggles, all **off by default** so the view starts uncluttered:
  - **Show IPv6** shows the IPv6 column.
  - **Show Docker/K8s/vEth** shows the column of container-runtime and pod
    addresses *inside* a guest (docker, veth, cni, flannel, calico, cilium,
    kube-* interfaces). Off by default so Kubernetes nodes don't bury their
    real addresses. It's empty for guests that don't run containers. A
    Proxmox LXC container's own NIC (`eth0`, connected by a veth pair) is
    its main interface and appears in the IPv4/IPv6 columns, not here; the
    `lxc` source only means the addresses came from Proxmox's container API.
  - **Show Node** shows the Node column, which matters less on single-node
    setups.
  - **Show Link-Local** shows `fe80::` / `169.254.x.x` addresses.
  - **Show Stopped** lists stopped guests, with any statically configured
    container addresses and SDN IPAM reservations.
- Auto-refresh every 3, 5, 10, 30 or 60 seconds, or off. A manual refresh
  button is also available. Polling pauses while the view isn't on screen.
- Flags **duplicate IPs** (the same address on more than one running guest or
  gateway) in red.
- **SDN IPAM integration** (built-in PVE IPAM):
  - fills in addresses for SDN guests that can't report their own (no guest
    agent, or stopped);
  - flags, in orange, an IPAM allocation the guest isn't actually using (for
    example a static IP that bypassed SDN DHCP);
  - flags **stale IPAM entries** whose MAC no longer matches any of the
    guest's NICs, or whose guest no longer exists;
  - lists **SDN gateways** and **reservations** that don't belong to a guest.
- The **Source** column shows where each row's addresses came from:
  `guest-agent`, `lxc`, `config` and/or `sdn-ipam`.
- Searches by IP, name, MAC, VMID, node, interface, bridge/VNet or source.
  Hidden columns are left out of the search.
- Empty address cells are never left blank, so missing data can't be mistaken
  for an unassigned address:
  - *None assigned*: the guest reported the interface, but it has no address
    in that family (for example a capture/monitoring interface).
  - *Link-local only*: only `fe80::` / `169.254.x.x` addresses, which are
    hidden until you tick Show Link-Local.
  - *Not reported by guest*: the NIC exists in the Proxmox config, but the
    guest agent doesn't report it (link down, driver missing).
  - *No guest agent configured*, *Guest agent not running*, or *No permission
    for guest agent*: the guest couldn't be asked at all.
- Rows that aren't a guest NIC say so in the Interface column instead of
  leaving it blank: *SDN gateway*, *IPAM reservation* (an IPAM entry with no
  guest), or *No matching NIC* (a stale IPAM entry whose MAC no guest NIC has).
- Every other column explains a missing value too (hover for details):
  - **ID:** *—* for gateways and reservations (no VMID).
  - **IPv4/IPv6:** *None in IPAM* (the IPAM entry has no address in that
    family) or *Unknown (hover for details)* (the guest couldn't be asked;
    the tooltip says why).
  - **Node:** *All nodes* for SDN gateways, *n/a* for reservations.
  - **MAC:** *n/a* for gateways, *None recorded* for reservations without one.
  - **Bridge/VNet:** *Not in VM config*: the guest reports a NIC whose MAC
    isn't in the Proxmox config, typically a PCI-passthrough/SR-IOV NIC.
  - **Source:** *Unavailable* when nothing could be read for the row.
  - Only the Docker/K8s/vEth column is left blank when empty.
- Double-click a guest row to jump to that guest.
- Works with both the light and dark Proxmox themes.
- Settings are remembered in your browser.

## How it works

The add-on runs entirely in the browser. Nothing new runs on the server: no
daemon, no new API endpoints, no extra open ports. The panel calls the
standard Proxmox API with your existing login session:

| Data | API call |
| --- | --- |
| Guest list and status | `GET /cluster/resources?type=vm` |
| NIC config (MAC, bridge, VLAN) | `GET /nodes/{node}/{qemu,lxc}/{vmid}/config` (cached for 60 s) |
| VM addresses | `GET /nodes/{node}/qemu/{vmid}/agent/network-get-interfaces` |
| Container addresses | `GET /nodes/{node}/lxc/{vmid}/interfaces` |
| SDN IPAM allocations | `GET /cluster/sdn/ipams/pve/status` (silently empty if SDN/IPAM isn't in use) |

Because it uses your session, normal Proxmox permissions apply: users only see
the guests they're allowed to see.

Proxmox VE has no plug-in API for its web interface. The installer adds one
`<script>` tag to `/usr/share/pve-manager/index.html.tpl` and drops the script
into `/usr/share/pve-manager/js/`. An apt hook puts the tag back if a
`pve-manager` upgrade overwrites the template.

## Requirements

### Proxmox VE

- **Proxmox VE 9.x.** Developed and tested on 9.1. It uses standard
  pve-manager and proxmox-widget-toolkit internals that also exist in 8.x, but
  8.x is untested.
- **Root shell access** on each node to install.
- **Install on every node of a cluster.** Each node serves its own copy of the
  web interface, so a node without the add-on won't show the menu entry when
  you browse to it. Data comes from the whole cluster either way.

### Virtual machines: QEMU guest agent (required)

VMs only report addresses through the **QEMU guest agent**. Each VM needs
both of the following:

1. **The agent enabled in the VM's Proxmox settings.** Turn it on under
   *VM → Options → QEMU Guest Agent → Use QEMU Guest Agent*, or from the shell:

   ```bash
   qm set <vmid> --agent enabled=1
   ```

   This adds a virtual serial device, so the VM must be **fully stopped and
   started again**. A reboot from inside the guest is not enough.

2. **The agent installed and running inside the guest:**

   | Guest OS | Install |
   | --- | --- |
   | Debian / Ubuntu | `apt install qemu-guest-agent && systemctl enable --now qemu-guest-agent` |
   | RHEL / Rocky / Alma / Fedora | `dnf install qemu-guest-agent && systemctl enable --now qemu-guest-agent` |
   | Alpine | `apk add qemu-guest-agent && rc-update add qemu-guest-agent && rc-service qemu-guest-agent start` |
   | Arch | `pacman -S qemu-guest-agent && systemctl enable --now qemu-guest-agent` |
   | Windows | Install the guest agent from the [virtio-win ISO](https://pve.proxmox.com/wiki/Windows_VirtIO_Drivers) (`guest-agent\qemu-ga-x86_64.msi`) |
   | Cloud images | Most include it; otherwise add `qemu-guest-agent` to the cloud-init `packages:` list |

   On some distributions the systemd unit is socket-activated and won't start
   until the agent device exists. If `systemctl enable` warns, stop and start
   the VM after step 1 and check again.

VMs that can't run the agent (network appliances, some firewalls, minimal
images) still appear in the list with their MAC and bridge, but no address.

### Containers (LXC)

Nothing is needed. Container addresses come straight from the host.

### SDN IPAM (optional)

SDN data is optional; without it, everything else works as described. For
IPAM records to appear:

- The zone must use the **built-in `pve` IPAM**. NetBox and phpIPAM are not
  read (see [Limitations](#limitations)).
- **DHCP must be enabled on the zone.** Proxmox only lists IPAM records for
  zones with DHCP turned on, even if IPs were allocated in other zones.
- The user needs **`SDN.Audit`** (or `SDN.Allocate`) on
  `/sdn/zones/<zone>/<vnet>`. Records for VNets you can't audit are silently
  left out.

Records are matched to guests by MAC address, so agent-less guests on SDN
VNets get their IPAM address without any guest-side software.

### User permissions

| What | Privilege |
| --- | --- |
| See the menu entry and the guest list | `VM.Audit` |
| See VM addresses from the guest agent | `VM.GuestAgent.Audit` (PVE 9), or `VM.Monitor` (PVE 8) |
| See SDN IPAM records | `SDN.Audit` or `SDN.Allocate` on the VNet |

`root@pam` and the built-in `Administrator`, `PVEAdmin`, `PVEAuditor`,
`PVEVMAdmin` and `PVEVMUser` roles include the VM privileges on PVE 9.
`Administrator`, `PVEAdmin` and `PVEAuditor` also include `SDN.Audit`. A user without guest-agent permission sees *No permission for
guest agent* for VMs.

### Browser

Any browser supported by the Proxmox web interface. After installing or
updating, **hard-refresh** the page (Ctrl+Shift+R, or Cmd+Shift+R on macOS).

## Install

On each Proxmox node, as root. Proxmox VE doesn't ship `git`, so download the
release archive with `curl` (included on every node):

```bash
VER=1.1.11
mkdir -p /root/pve-ip-view && cd /root/pve-ip-view
curl -fsSL "https://github.com/SutibuRojazu/pve-ip-view/archive/refs/tags/v${VER}.tar.gz" | tar xz --strip-components=1
./install.sh
```

If you've installed `git` (`apt install git`), cloning works too:

```bash
git clone https://github.com/SutibuRojazu/pve-ip-view.git && cd pve-ip-view && ./install.sh
```

Then hard-refresh the browser and open **Datacenter → All Interfaces** (just
below *SDN*).

The installer:

1. Copies itself and the script to `/usr/local/share/pve-ip-view/` (so the apt
   hook can re-apply later).
2. Installs `/usr/share/pve-manager/js/pve-ip-view.js`.
3. Adds one `<script>` line to `/usr/share/pve-manager/index.html.tpl`, with a
   content-hash version so browsers pick up changes.
4. Writes the apt hook `/etc/apt/apt.conf.d/99-pve-ip-view`.
5. Restarts `pveproxy`. This briefly interrupts the web interface only; running
   guests are unaffected.

Running `./install.sh` again is safe.

### Update

Repeat the install steps with the new version number in `VER` (see
[Releases](https://github.com/SutibuRojazu/pve-ip-view/releases)), on every
node, then hard-refresh the browser.

### Check which guests will report addresses

```bash
./install.sh --check
```

Lists every VM on **the local node** with its agent setting and whether the
agent responds, plus the exact fix for each one that doesn't. Run it on each
node.

```
VMID    NAME                   STATUS   AGENT-CFG  RESULT
100     k8s-cp-01              running  yes        OK
101     nids-sensor            running  yes        agent not responding: install/start qemu-guest-agent inside the guest
102     appliance-01           running  no         enable: qm set 102 --agent enabled=1, then stop/start the VM
```

## Uninstall

```bash
/usr/local/share/pve-ip-view/install.sh --uninstall
```

Removes the script tag, the script, the apt hook and the saved copy, then
restarts `pveproxy`.

## Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| No *All Interfaces* entry under Datacenter | Hard-refresh the browser. Make sure the add-on is installed on the node whose address you browse to. Check with `grep pve-ip-view /usr/share/pve-manager/index.html.tpl`. |
| Entry disappeared after an update | The apt hook should restore it. If it didn't, run `/usr/local/share/pve-ip-view/install.sh` and hard-refresh. |
| *None assigned* on an interface | The guest reports the interface but it has no address in that family. Expected for capture/monitoring (listen-only) interfaces; otherwise check the guest's network config. |
| *Not in VM config* under Bridge/VNet | The guest reports a NIC that isn't in the VM's Proxmox network config: usually a PCI-passthrough or SR-IOV NIC, or a MAC changed inside the guest. |
| *Not reported by guest* | The NIC is in the VM's Proxmox config but the guest agent doesn't list it. Check that the interface is up and its driver is loaded inside the guest. |
| *No guest agent configured* | Enable the agent in the VM's options, then stop and start the VM. |
| *Guest agent not running* | Install and start `qemu-guest-agent` inside the VM. Test from the host with `qm guest cmd <vmid> ping`. |
| *No permission for guest agent* | Grant `VM.GuestAgent.Audit` (PVE 9) or `VM.Monitor` (PVE 8). |
| A Kubernetes/Docker host shows few addresses | Working as intended: pod and bridge addresses are in the hidden *Docker/K8s/vEth* column. Tick *Show Docker/K8s/vEth* to show it. |
| No IPv6 addresses | The IPv6 column is hidden by default. Tick *Show IPv6*. |
| Orange address with a warning icon | SDN IPAM allocated that address to this NIC, but the guest reports a different one. Usually a static IP configured inside the guest; either switch the guest to DHCP or correct the IPAM entry. |
| Orange icon next to a guest's name, on a row with no interface | Stale SDN IPAM entry: the guest no longer has a NIC with the recorded MAC (NIC removed or MAC changed). Delete the entry in *SDN → IPAM*. |
| *IPAM* row with a warning | IPAM entry for a VMID that no longer exists. Delete it in *SDN → IPAM*. |
| No SDN data at all | The zone must use the `pve` IPAM with DHCP enabled, and you need `SDN.Audit` on the VNet. |
| A duplicate is flagged on a cluster or floating IP | A shared address (keepalived, kube-vip, etc.) may legitimately move between guests. The flag is informational. |
| Red error text in the summary bar | The guest list request failed. Usually the login session expired; reload the page. |

## Limitations

- **Guests without a working guest agent** (appliances, some BSDs and
  firewalls) show MAC and bridge but no address, unless they're on an SDN VNet
  with PVE IPAM. A future version could match MACs against the host's
  ARP/neighbor table to fill these in.
- **SDN IPAM:**
  - **Only the built-in `pve` IPAM is read.** Proxmox's API rejects this
    request for NetBox and phpIPAM. Supporting those would mean the browser
    querying them directly with their own API credentials.
  - **Only zones with DHCP enabled.** Proxmox's API leaves out IPAM records
    for zones without DHCP, even if addresses were allocated there.
  - **Permission gaps are silent.** Records for VNets where you lack
    `SDN.Audit` are left out without an error, so an under-privileged user
    sees fewer reservations and gets no mismatch warnings for those VNets.
  - **Mismatch checks need a reporting guest.** A guest that can't report its
    own addresses (no agent) can't be checked against its IPAM allocation; it
    simply shows the allocated address.
- **Container-runtime interfaces are detected heuristically**: by name
  (docker, br-, veth, cni, flannel, cali, cilium, kube-*, Security Onion's
  sobridge, etc.) or because their MAC is randomly generated (locally
  administered) and not in the VM's Proxmox config, which is how Docker
  bridges and veth pairs get their MACs whatever they're called. A real NIC
  whose MAC was changed inside the guest to a random one would be put in the
  Docker/K8s/vEth column too. Those addresses are excluded from duplicate
  detection, since pod and Docker ranges overlap by design.
- **Polling is client-side**: each open browser tab makes its own requests
  (about one per running guest per refresh, at most 8 in parallel, plus one
  IPAM request). For very large clusters, use a longer refresh interval.
- This is an unofficial add-on. Proxmox doesn't support modifications to its
  web interface; uninstall it before asking Proxmox for help with UI problems.

## License

[MIT](LICENSE)
