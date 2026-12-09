#!/bin/bash
# pve-ip-view installer: adds Datacenter -> All Interfaces to the Proxmox VE web UI.
# Run as root on EVERY node in the cluster (each node serves its own web UI).
#   ./install.sh              install / update
#   ./install.sh --check      report which guests can be shown (guest agent status)
#   ./install.sh --uninstall  remove everything
#   ./install.sh --reapply    used by the apt hook after pve-manager upgrades
set -euo pipefail

JS_NAME="pve-ip-view.js"
JS_DST="/usr/share/pve-manager/js/${JS_NAME}"
KEEP_DIR="/usr/local/share/pve-ip-view"
TPL="/usr/share/pve-manager/index.html.tpl"
HOOK="/etc/apt/apt.conf.d/99-pve-ip-view"
MARK="pve-ip-view"
SRC_DIR="$(cd "$(dirname "$0")" && pwd)"

[ "$(id -u)" -eq 0 ] || { echo "Run as root." >&2; exit 1; }
[ -f "$TPL" ] || { echo "Not a Proxmox VE node ($TPL missing)." >&2; exit 1; }

ACTION="${1:-install}"
case "$ACTION" in
    install|--install|--reapply|--uninstall|--check) ;;
    -h|--help) sed -n '2,8p' "$0"; exit 0 ;;
    *) echo "Unknown option: $ACTION (try --help)" >&2; exit 2 ;;
esac

if [ "$ACTION" = "--check" ]; then
    echo "Local node: $(hostname) - $(pveversion)"
    grep -q "$MARK" "$TPL" && echo "Web UI add-on: installed" || echo "Web UI add-on: NOT installed on this node"
    echo
    printf '%-7s %-22s %-8s %-10s %s\n' VMID NAME STATUS AGENT-CFG RESULT
    qm list | awk 'NR>1 {print $1, $2, $3}' | while read -r id name status; do
        cfg="$(qm config "$id" | awk -F': ' '/^agent:/{print $2}')"
        if [[ "$cfg" =~ ^(1|enabled=1) ]]; then enabled=yes; else enabled=no; fi
        if [ "$status" != running ]; then
            result="-"
        elif [ "$enabled" = no ]; then
            result="enable: qm set $id --agent enabled=1, then stop/start the VM"
        elif timeout 5 qm guest cmd "$id" ping >/dev/null 2>&1; then
            result="OK"
        else
            result="agent not responding: install/start qemu-guest-agent inside the guest"
        fi
        printf '%-7s %-22s %-8s %-10s %s\n' "$id" "${name:0:22}" "$status" "$enabled" "$result"
    done
    echo
    echo "Containers (LXC) need no agent: $(pct list 2>/dev/null | awk 'NR>1' | wc -l) found."
    exit 0
fi

if [ "$ACTION" = "--uninstall" ]; then
    sed -i "/${MARK}/d" "$TPL"
    rm -f "$JS_DST" "$HOOK"
    rm -rf "$KEEP_DIR"
    systemctl restart pveproxy
    echo "pve-ip-view removed. Hard-refresh the browser (Ctrl/Cmd+Shift+R)."
    exit 0
fi

# Keep a copy outside the package tree, so the apt hook can restore it.
mkdir -p "$KEEP_DIR"
if [ "$SRC_DIR" != "$KEEP_DIR" ]; then
    install -m 0644 "$SRC_DIR/$JS_NAME" "$KEEP_DIR/$JS_NAME"
    install -m 0755 "$SRC_DIR/install.sh" "$KEEP_DIR/install.sh"
fi
install -m 0644 "$KEEP_DIR/$JS_NAME" "$JS_DST"

# Add the script tag right after pvemanagerlib.js (idempotent). The version
# query string busts the browser cache whenever the file changes.
VER="$(md5sum "$JS_DST" | cut -c1-10)"
TAG="    <script type=\"text/javascript\" src=\"/pve2/js/${JS_NAME}?ver=${VER}\"></script><!-- ${MARK} -->"
sed -i "/${MARK}/d" "$TPL"
if ! grep -q 'pvemanagerlib.js' "$TPL"; then
    echo "Could not find pvemanagerlib.js in $TPL; template layout changed. Aborting." >&2
    exit 1
fi
sed -i "/pvemanagerlib.js/a\\
${TAG}" "$TPL"

# Re-apply automatically after any pve-manager upgrade rewrites the template.
cat > "$HOOK" <<EOF
// Re-apply pve-ip-view after package upgrades (pve-manager overwrites index.html.tpl)
DPkg::Post-Invoke { "if [ -x ${KEEP_DIR}/install.sh ] && [ -f ${TPL} ] && ! grep -q ${MARK} ${TPL}; then ${KEEP_DIR}/install.sh --reapply >/dev/null 2>&1 || true; fi"; };
EOF

systemctl restart pveproxy
echo "pve-ip-view installed (version ${VER})."
echo "Hard-refresh the browser (Ctrl/Cmd+Shift+R), then open Datacenter -> All Interfaces."
