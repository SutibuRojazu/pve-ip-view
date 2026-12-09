# pve-ip-view

A live **IP Addresses** view for the Proxmox VE web interface. It adds
**Datacenter → IP Addresses**, a table of every guest's IP addresses that
updates on its own as VMs and containers start, stop or change address.

![IP Addresses view](docs/screenshot.png)

*Screenshot uses sample data.*

## Why

The built-in **Datacenter → SDN → IPAM** view only lists guests attached to
SDN VNets with DHCP. Guests on ordinary Linux bridges (`vmbr0` and so on),
which is how most clusters are set up, never show up there. pve-ip-view asks
each guest directly instead, so it covers every VM and container no matter how
it's networked.

## Features

- One row per address: VMID, name, type (VM/CT), node, IP/prefix, family,
  interface, MAC, bridge and VLAN tag, and data source.
- Auto-refresh every 3, 5, 10, 30 or 60 seconds, or off. A manual refresh button
  is also available. Polling pauses while the view isn't on screen.
- Flags **duplicate IPs** (the same address on more than one running guest) in red.
- Searches by IP, name, MAC, VMID, node, interface or bridge.
- Toggles for IPv6, link-local addresses, stopped guests, and hiding
  container-runtime interfaces (docker, veth, cni, flannel, calico, cilium,
  kube-*). Hiding is on by default, so Kubernetes nodes don't list hundreds of
  pod addresses.
- Stopped containers show their statically configured addresses (with
  *Show stopped*).
- Guests that can't report an address say why: *No guest agent configured*,
  *Guest agent not running*, or *No permission for guest agent*.
- Double-click a row to jump to that guest.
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

### User permissions

| What | Privilege |
| --- | --- |
| See the menu entry and the guest list | `VM.Audit` |
| See VM addresses from the guest agent | `VM.GuestAgent.Audit` (PVE 9), or `VM.Monitor` (PVE 8) |

`root@pam` and the built-in `Administrator`, `PVEAdmin`, `PVEAuditor`,
`PVEVMAdmin` and `PVEVMUser` roles include both on PVE 9. A user without guest-agent permission sees *No permission for
guest agent* for VMs.

### Browser

Any browser supported by the Proxmox web interface. After installing or
updating, **hard-refresh** the page (Ctrl+Shift+R, or Cmd+Shift+R on macOS).

## Install

On each Proxmox node, as root:

```bash
git clone https://github.com/SutibuRojazu/pve-ip-view.git
cd pve-ip-view
./install.sh
```

Without git, copy `install.sh` and `pve-ip-view.js` into one directory on the
node and run `./install.sh` from there.

Then hard-refresh the browser and open **Datacenter → IP Addresses** (just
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

Running `./install.sh` again is safe; use it to update.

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
| No *IP Addresses* entry under Datacenter | Hard-refresh the browser. Make sure the add-on is installed on the node whose address you browse to. Check with `grep pve-ip-view /usr/share/pve-manager/index.html.tpl`. |
| Entry disappeared after an update | The apt hook should restore it. If it didn't, run `/usr/local/share/pve-ip-view/install.sh` and hard-refresh. |
| *No guest agent configured* | Enable the agent in the VM's options, then stop and start the VM. |
| *Guest agent not running* | Install and start `qemu-guest-agent` inside the VM. Test from the host with `qm guest cmd <vmid> ping`. |
| *No permission for guest agent* | Grant `VM.GuestAgent.Audit` (PVE 9) or `VM.Monitor` (PVE 8). |
| A Kubernetes/Docker host shows few addresses | Working as intended: pod and bridge interfaces are hidden. Untick *Hide docker/k8s/veth* to see them. |
| A duplicate is flagged on a cluster or floating IP | A shared address (keepalived, kube-vip, etc.) may legitimately move between guests. The flag is informational. |
| Red error text in the summary bar | The guest list request failed. Usually the login session expired; reload the page. |

## Limitations

- Guests without a working guest agent (appliances, some BSDs and firewalls)
  show MAC and bridge but no address. A future version could match MACs
  against the host's ARP/neighbor table to fill these in.
- Polling is client-side: each open browser tab makes its own requests (about
  one per running guest per refresh, at most 8 in parallel). For very large
  clusters, use a longer refresh interval.
- This is an unofficial add-on. Proxmox doesn't support modifications to its
  web interface; uninstall it before asking Proxmox for help with UI problems.

## License

[MIT](LICENSE)
