# Changelog

## 1.1.11

- Fix: Docker bridges with custom names (e.g. Security Onion's `sobridge`)
  were listed as their own interface with a Docker IP in the IPv4 column.
  Interfaces whose MAC isn't in the VM's Proxmox config and is randomly
  generated (locally administered) now go to the Docker/K8s/vEth column,
  whatever they're named. `sobridge` was also added to the name list.

## 1.1.10

- The **Docker/K8s/vEth** column header has a tooltip explaining what it
  lists (container-runtime interfaces inside the guest) and why it's empty
  for most guests, including Proxmox LXC containers.

## 1.1.9

- No more unexplained blank cells (except the Docker/K8s/vEth column): ID,
  IPv4/IPv6, Node, MAC, Bridge/VNet and Source show a dimmed label with a
  tooltip when there's no value, e.g. *None in IPAM*, *Unknown*,
  *All nodes*, *None recorded*, *Unavailable*. In IPv4/IPv6, *Unknown* reads
  *Unknown (hover for details)* when a tooltip explains why.
- NICs the guest reports but that aren't in the Proxmox config (PCI
  passthrough, SR-IOV) are labelled *Not in VM config* under Bridge/VNet.
- Guests with no NICs show *No NICs configured* consistently.

## 1.1.8

- The Interface column labels rows that aren't a guest NIC instead of leaving
  them blank: **SDN gateway**, **IPAM reservation**, **No matching NIC**
  (stale IPAM entry) and **No NICs configured**, each with a tooltip.

## 1.1.7

- Interfaces the guest reports with no address now say **None assigned**
  (with a tooltip) instead of leaving the cell blank, for example
  capture/monitoring interfaces. Interfaces with only hidden link-local
  addresses say **Link-local only**.
- NICs in the Proxmox config that the guest agent doesn't report now say
  **Not reported by guest** (was "No address reported").
- The Source column shows the reporting source for these interfaces too.

## 1.1.6

- Renamed the **docker/k8s/veth** column and its checkbox to
  **Docker/K8s/vEth**.

## 1.1.5

- All toolbar toggles now read **Show …** (Show IPv6, Show docker/k8s/veth,
  Show Node, Show Link-Local, Show Stopped) and are unticked by default. What
  the view shows by default is unchanged. Saved choices from earlier versions
  are converted automatically.

## 1.1.4

- For consistency with the other toggles, **Link-local** is now **Hide
  Link-Local** and **Show stopped** is now **Hide Stopped**; both are on by
  default. Previously saved choices are converted automatically.

## 1.1.3

- Name column now defaults to a fixed 200 px instead of stretching across
  the spare width; the Source column takes up the remaining space.

## 1.1.2

- Heading and dimmed text (notes, VLAN tags, interface labels) are now
  readable in the Proxmox dark theme; they no longer use fixed grey colours.
- Columns reordered: ID, Name, IPv4, IPv6, docker/k8s/veth, Node, Type,
  Interface, MAC, Bridge/VNet, Source.
- New **Hide Node** toggle, on by default. A hidden Node column is left out
  of the search.

## 1.1.1

- Renamed the menu entry from **IP Addresses** to **All Interfaces**, since
  the view also shows MACs, bridges/VNets and container/pod interfaces.
- Added a heading at the top of the view describing what it covers, plus the
  installed version.

## 1.1.0

- One row per guest network interface, with separate **IPv4**, **IPv6** and
  **docker/k8s/veth** columns (IPv6 addresses no longer get their own rows).
- **Hide IPv6** and **Hide docker/k8s/veth** now hide their columns, and are
  on by default.
- SDN IPAM integration (built-in PVE IPAM): fills in addresses for agent-less
  and stopped SDN guests, flags allocations the guest isn't using, flags stale
  entries, and lists gateways and reservations.
- Source column lists every source for a row (`guest-agent`, `lxc`, `config`,
  `sdn-ipam`).
- `install.sh --check` reports guest agent status per VM.

## 1.0.0

- Initial release: Datacenter → IP Addresses with auto-refresh, duplicate
  detection, search and filters.
