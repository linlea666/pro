#!/usr/bin/env bash
# KOLCue 远程数据源插件（kolcue-relay）的安装和管理命令。和信号灯完全分开：自己的目录、用户、配置、数据库、systemd 服务。
#
# 安装（在服务器上，任选一种）：
#   curl -fsSL https://raw.githubusercontent.com/linlea666/pro/main/relay/deploy/relay.sh | sudo bash -s -- install --allow-ip <KOLCue 服务器 IP>
#   sudo bash /opt/signallight/current/relay/deploy/relay.sh install --allow-ip <KOLCue 服务器 IP>
# 安装选项：
#   --allow-ip LIST   只允许这些 IP 访问插件，逗号分隔（强烈建议填 KOLCue 服务器的 IP）
#   --domain NAME     有域名时：装 Caddy，自动申请 HTTPS 证书（80 / 443 端口要放行），插件只听本机
#                     不填：插件自己用自签名证书提供 HTTPS（KOLCue 那边要信任这张证书）
#   --port N          插件端口（默认 7600）
#   --branch NAME     部署哪个分支（默认 main）
#   --no-firewall     不修改 ufw
#
# 之后：sudo kolcue-relay status | logs [行数] | restart | start | stop | update [--force] | config | secret | uninstall [--purge]
set -euo pipefail

RL_HOME="${RL_HOME:-/opt/kolcue-relay}"
RL_DATA="${RL_DATA:-/var/lib/kolcue-relay}"
RL_ETC="${RL_ETC:-/etc/kolcue-relay}"
RL_ENV="$RL_ETC/relay.env"
RL_USER="kolcue-relay"
RL_SERVICE="kolcue-relay"
RL_REPO="${RL_REPO:-https://github.com/linlea666/pro.git}"
RL_BRANCH="${RL_BRANCH:-main}"
RL_KEEP=3
# the site gets the default weight (100): under contention the relay wins CPU / disk, and the OOM killer takes the site first
RL_CPU_WEIGHT=500
RL_HEAP_MB=160

c_green=$'\033[32m'; c_red=$'\033[31m'; c_yellow=$'\033[33m'; c_bold=$'\033[1m'; c_off=$'\033[0m'
info() { echo "${c_green}==>${c_off} $*"; }
warn() { echo "${c_yellow}[警告]${c_off} $*" >&2; }
die() { echo "${c_red}[错误]${c_off} $*" >&2; exit 1; }
require_root() { [ "$(id -u)" -eq 0 ] || die "请使用 root 运行（在命令前加 sudo）"; }

env_get() { grep -E "^$1=" "$RL_ENV" 2>/dev/null | tail -1 | cut -d= -f2- || true; }
env_set() { # env_set KEY VALUE (replace or append)
  if grep -qE "^$1=" "$RL_ENV"; then sed -i "s#^$1=.*#$1=$2#" "$RL_ENV"; else echo "$1=$2" >>"$RL_ENV"; fi
}
port() { local l; l=$(env_get RELAY_LISTEN); echo "${l##*:}"; }
scheme() { [ -n "$(env_get RELAY_TLS_CERT)" ] && echo https || echo http; }
health_url() { echo "$(scheme)://127.0.0.1:$(port)/healthz"; }
current_release() { readlink -f "$RL_HOME/current" 2>/dev/null || true; }
release_version() { cat "$1/.version" 2>/dev/null || echo unknown; }
public_ip() { curl -fsS --max-time 4 https://api.ipify.org 2>/dev/null || hostname -I 2>/dev/null | awk '{print $1}'; }
as_user() { runuser -u "$RL_USER" -- env HOME="$RL_DATA/.home" "$@"; }

wait_healthy() { # wait_healthy [seconds]
  local url; url=$(health_url)
  for _ in $(seq 1 "${1:-30}"); do
    curl -fsSk --max-time 3 "$url" 2>/dev/null | grep -q '"ok":true' && return 0
    sleep 1
  done
  return 1
}

node_ok() { # Node 22.6+ (type stripping)
  command -v node >/dev/null && node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=6)?0:1)'
}

# Clone the repository and copy relay/ into a new release directory. Prints the directory.
build_release() {
  local ts tmp tree rel
  ts=$(date +%Y%m%d%H%M%S)
  tmp=$(mktemp -d)
  info "拉取代码：$RL_REPO（$RL_BRANCH）" >&2
  git clone --quiet --depth 1 --branch "$RL_BRANCH" "$RL_REPO" "$tmp/src" >&2 || { rm -rf "$tmp"; die "拉取代码失败"; }
  [ -d "$tmp/src/relay" ] || { rm -rf "$tmp"; die "仓库里没有 relay/ 目录"; }
  # the version is the relay/ tree hash: website-only commits do not redeploy the relay
  tree=$(git -C "$tmp/src" rev-parse --short=10 HEAD:relay)
  rel="$RL_HOME/releases/$ts-$tree"
  mkdir -p "$RL_HOME/releases"
  cp -a "$tmp/src/relay" "$rel"
  rm -rf "$tmp" "$rel/node_modules"
  echo "$tree" >"$rel/.version"
  chown -R "$RL_USER:$RL_USER" "$rel"
  info "安装依赖（npm ci）…" >&2
  as_user bash -c "cd '$rel' && nice -n 10 npm ci --omit=dev --no-audit --no-fund --loglevel=error" >&2 || { rm -rf "$rel"; die "安装依赖失败"; }
  chmod +x "$rel/deploy/relay.sh"
  echo "$rel"
}

remote_version() { # tree hash of relay/ on the branch, without cloning everything
  local tmp v
  tmp=$(mktemp -d)
  if git clone --quiet --depth 1 --branch "$RL_BRANCH" --filter=blob:none --no-checkout "$RL_REPO" "$tmp/src" 2>/dev/null; then
    v=$(git -C "$tmp/src" rev-parse --short=10 HEAD:relay 2>/dev/null || true)
  fi
  rm -rf "$tmp"
  echo "${v:-}"
}

switch_to() {
  ln -sfn "$1" "$RL_HOME/.current-new"
  mv -T "$RL_HOME/.current-new" "$RL_HOME/current"
}

prune_releases() {
  local cur d
  cur=$(current_release)
  ls -1dt "$RL_HOME"/releases/*/ 2>/dev/null | sed 's#/$##' | tail -n +"$((RL_KEEP + 1))" | while read -r d; do
    [ "$d" = "$cur" ] || rm -rf "$d"
  done
}

write_unit() {
  local node; node=$(command -v node)
  cat >/etc/systemd/system/$RL_SERVICE.service <<EOF
[Unit]
Description=KOLCue 远程数据源插件（kolcue-relay/1）
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$RL_USER
Group=$RL_USER
WorkingDirectory=$RL_HOME/current
EnvironmentFile=$RL_ENV
Environment=NODE_ENV=production
Environment=HOME=$RL_DATA/.home
ExecStart=$node --no-warnings --experimental-strip-types --max-old-space-size=$RL_HEAP_MB $RL_HOME/current/src/main.ts
Restart=always
RestartSec=3
TimeoutStopSec=10
# priority over the website on this box (it runs at the defaults)
Nice=-5
CPUWeight=$RL_CPU_WEIGHT
IOWeight=$RL_CPU_WEIGHT
MemoryLow=128M
OOMScoreAdjust=-800
LimitNOFILE=65536
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=$RL_DATA

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable "$RL_SERVICE" >/dev/null 2>&1
}

setup_caddy() { # setup_caddy DOMAIN PORT
  if ! command -v caddy >/dev/null; then
    info "安装 Caddy（自动申请和续期 HTTPS 证书）"
    apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https gnupg >/dev/null
    curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt >/etc/apt/sources.list.d/caddy-stable.list
    apt-get update -qq && apt-get install -y -qq caddy >/dev/null
  fi
  cat >/etc/caddy/kolcue-relay.caddy <<EOF
$1 {
	reverse_proxy 127.0.0.1:$2 {
		# /v1/stream is a long-lived SSE response: no buffering
		flush_interval -1
	}
}
EOF
  local cf=/etc/caddy/Caddyfile
  if [ ! -s "$cf" ] || grep -q "The Caddyfile is an easy way" "$cf"; then
    echo "import /etc/caddy/kolcue-relay.caddy" >"$cf"   # the package's sample site only
  elif ! grep -q "kolcue-relay.caddy" "$cf"; then
    echo "import /etc/caddy/kolcue-relay.caddy" >>"$cf"
  fi
  caddy validate --config "$cf" --adapter caddyfile >/dev/null 2>&1 || die "Caddy 配置检查失败：caddy validate --config $cf"
  systemctl reload caddy 2>/dev/null || systemctl restart caddy
}

self_signed() { # self_signed IP
  local d="$RL_ETC/tls"
  mkdir -p "$d"
  if [ ! -f "$d/cert.pem" ]; then
    info "生成自签名证书（IP $1，10 年）"
    openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=$1" -addext "subjectAltName=IP:$1" \
      -keyout "$d/key.pem" -out "$d/cert.pem" >/dev/null 2>&1
  fi
  chown root:"$RL_USER" "$d" "$d/key.pem" "$d/cert.pem"
  chmod 750 "$d"; chmod 640 "$d/key.pem"; chmod 644 "$d/cert.pem"
  env_set RELAY_TLS_CERT "$d/cert.pem"
  env_set RELAY_TLS_KEY "$d/key.pem"
}

print_access() {
  local url domain
  domain=$(env_get RELAY_DOMAIN)
  if [ -n "$domain" ]; then url="https://$domain"; else url="https://$(public_ip):$(port)"; fi
  echo
  echo "  填到 KOLCue 后台「配置 → 数据源 · 远程插件」："
  echo "    地址：  ${c_bold}$url${c_off}"
  echo "    密钥：  ${c_bold}$(env_get RELAY_SECRET)${c_off}"
  if [ -z "$domain" ] && [ -f "$RL_ETC/tls/cert.pem" ]; then
    echo "    证书：  自签名，SHA-256 指纹 $(openssl x509 -in "$RL_ETC/tls/cert.pem" -noout -fingerprint -sha256 | cut -d= -f2)"
    echo "            KOLCue 要信任这张证书（证书文件 $RL_ETC/tls/cert.pem），否则请改用 --domain"
  fi
  echo
}

cmd_install() {
  require_root
  local port=7600 allow="" domain="" firewall=1
  while [ $# -gt 0 ]; do
    case "$1" in
      --port) port="$2"; shift 2 ;;
      --allow-ip) allow="$2"; shift 2 ;;
      --domain) domain="$2"; shift 2 ;;
      --branch) RL_BRANCH="$2"; shift 2 ;;
      --repo) RL_REPO="$2"; shift 2 ;;
      --no-firewall) firewall=0; shift ;;
      *) die "未知参数：$1" ;;
    esac
  done
  echo; echo "${c_bold}KOLCue 远程数据源插件 安装${c_off}"; echo
  export DEBIAN_FRONTEND=noninteractive
  local need=""
  for c in git curl openssl make g++ python3; do command -v "$c" >/dev/null || need=1; done
  if [ -n "$need" ]; then info "安装系统依赖"; apt-get update -qq; apt-get install -y -qq git curl ca-certificates openssl build-essential python3 >/dev/null; fi
  if ! node_ok; then
    info "安装 Node.js 22"
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
    apt-get install -y -qq nodejs >/dev/null
    node_ok || die "需要 Node 22.6 以上，当前 $(node -v 2>/dev/null || echo 无)"
  fi
  info "Node $(node -v)"

  id "$RL_USER" >/dev/null 2>&1 || useradd --system --home-dir "$RL_DATA/.home" --shell /usr/sbin/nologin "$RL_USER"
  mkdir -p "$RL_HOME/releases" "$RL_DATA/.home" "$RL_ETC"
  chown -R "$RL_USER:$RL_USER" "$RL_DATA" "$RL_HOME/releases"
  chmod 750 "$RL_DATA"

  if [ ! -f "$RL_ENV" ]; then
    info "生成配置 $RL_ENV"
    cat >"$RL_ENV" <<EOF
# KOLCue 远程数据源插件配置。修改后执行：sudo kolcue-relay restart
RELAY_LISTEN=0.0.0.0:$port
# 签名共享密钥，和 KOLCue 后台填的一致；改了两边都要改
RELAY_SECRET=$(openssl rand -hex 32)
# 只允许这些 IP 访问，逗号分隔；留空不限
RELAY_ALLOW_IPS=$allow
RELAY_DB=$RL_DATA/relay.db
# 打上游的全局限速（次/秒）
RELAY_MAX_RPS=3
EOF
  else
    info "保留已有配置 $RL_ENV（密钥不变）"
    [ -z "$allow" ] || env_set RELAY_ALLOW_IPS "$allow"
  fi
  chown root:"$RL_USER" "$RL_ENV"; chmod 640 "$RL_ENV"

  if [ -n "$domain" ]; then
    env_set RELAY_DOMAIN "$domain"
    env_set RELAY_LISTEN "127.0.0.1:$port"
    env_set RELAY_TRUST_PROXY 1
    sed -i '/^RELAY_TLS_CERT=/d; /^RELAY_TLS_KEY=/d' "$RL_ENV"
    setup_caddy "$domain" "$port"
  elif [ -z "$(env_get RELAY_DOMAIN)" ]; then
    env_set RELAY_LISTEN "0.0.0.0:$port"
    self_signed "$(public_ip)"
  fi

  local rel; rel=$(build_release)
  switch_to "$rel"
  install -m 755 "$rel/deploy/relay.sh" /usr/local/bin/kolcue-relay
  write_unit
  info "启动服务"
  systemctl restart "$RL_SERVICE"
  wait_healthy 30 || { journalctl -u "$RL_SERVICE" -n 30 --no-pager >&2; die "服务没有在 30 秒内就绪"; }

  if [ "$firewall" = "1" ] && command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then
    if [ -n "$domain" ]; then
      ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null; info "ufw 已放行 80、443"
    elif [ -n "$allow" ]; then
      for ip in ${allow//,/ }; do ufw allow from "$ip" to any port "$(port)" proto tcp >/dev/null; done
      info "ufw 已对 $allow 放行端口 $(port)"
    else
      ufw allow "$(port)/tcp" >/dev/null; info "ufw 已放行端口 $(port)"
    fi
  fi

  echo; echo "${c_green}${c_bold}安装完成${c_off}  版本 $(release_version "$rel")"
  print_access
  if [ -n "$domain" ]; then
    echo "  ${c_yellow}提示：${c_off}云服务器安全组要放行 TCP 80、443；域名 $domain 要先解析到这台服务器。"
  else
    echo "  ${c_yellow}提示：${c_off}云服务器安全组要放行 TCP $(port)（最好只对 KOLCue 服务器的 IP 放行）。"
  fi
  [ -n "$(env_get RELAY_ALLOW_IPS)" ] || echo "  ${c_yellow}安全：${c_off}还没有设置 IP 白名单，建议：sudo kolcue-relay config 里填 RELAY_ALLOW_IPS"
  echo "  常用命令：sudo kolcue-relay status | logs | update | secret"
  echo
}

cmd_update() {
  require_root
  local force=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --force) force=1; shift ;;
      --branch) RL_BRANCH="$2"; shift 2 ;;
      *) die "未知参数：$1" ;;
    esac
  done
  exec 9>/var/lock/kolcue-relay-update.lock
  flock -n 9 || die "另一个更新正在进行中"
  local prev cur_ver latest rel
  prev=$(current_release)
  [ -n "$prev" ] && [ -d "$prev" ] || die "还没有安装，请先运行 install"
  cur_ver=$(release_version "$prev")
  latest=$(remote_version)
  [ -n "$latest" ] || die "无法访问仓库 $RL_REPO（$RL_BRANCH）"
  if [ "$latest" = "$cur_ver" ] && [ "$force" = "0" ]; then
    info "插件已经是最新版本 $cur_ver（只改了网站的提交不会触发插件更新；强制重装：--force）"
    systemctl is-active --quiet "$RL_SERVICE" || { systemctl start "$RL_SERVICE"; info "服务原本没有运行，已启动"; }
    return 0
  fi
  info "插件 $cur_ver → $latest"
  rel=$(build_release)
  switch_to "$rel"
  write_unit
  systemctl restart "$RL_SERVICE"
  if wait_healthy 30; then
    install -m 755 "$rel/deploy/relay.sh" /usr/local/bin/kolcue-relay
    prune_releases
    info "${c_bold}更新成功${c_off}：$cur_ver → $(release_version "$rel")（KOLCue 会按 after_seq 自动续传）"
    return 0
  fi
  warn "新版本没有通过健康检查，回滚到 $cur_ver"
  journalctl -u "$RL_SERVICE" -n 30 --no-pager >&2 || true
  switch_to "$prev"
  systemctl restart "$RL_SERVICE"
  wait_healthy 30 && die "已回滚到 $cur_ver，失败的版本留在 $rel" || die "回滚后仍未就绪，请看 sudo kolcue-relay logs"
}

cmd_status() {
  local cur; cur=$(current_release)
  echo "${c_bold}版本：${c_off}$(release_version "$cur")  （$cur）"
  systemctl --no-pager --lines=0 status "$RL_SERVICE" 2>/dev/null | head -6 || true
  echo "${c_bold}健康检查：${c_off}"
  curl -fsSk --max-time 5 "$(health_url)" && echo || echo "  ${c_red}无响应${c_off}"
  echo "${c_bold}上游连通性：${c_off}"
  local code
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 8 -X POST -H 'Content-Type: application/json' \
    -d '{"days":"30d","name":"","channel":"Binance","pageSize":1,"pageNum":1,"orderBy":1,"loading":false}' \
    https://api-v2.cryptostrategyget.com/v1/user/api/follow/index/trader/list || true)
  echo "  cryptostrategyget：HTTP $code"
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 8 https://fapi.binance.com/fapi/v1/ping || true)
  echo "  fapi.binance.com（标记价）：HTTP $code"
  echo "${c_bold}资源：${c_off}内存 $(systemctl show -p MemoryCurrent --value "$RL_SERVICE" 2>/dev/null | awk '{printf "%.0f MB", $1/1048576}')，数据库 $(du -sh "$RL_DATA" 2>/dev/null | cut -f1)"
  echo "${c_bold}最近 24 小时的警告和错误：${c_off}"
  journalctl -u "$RL_SERVICE" --since "-24h" --no-pager -o cat 2>/dev/null | grep -E '"level":"(warn|error)"' | tail -15 || true
  echo "${c_bold}最近一次成交延迟统计：${c_off}"
  journalctl -u "$RL_SERVICE" --since "-24h" --no-pager -o cat 2>/dev/null | grep '"msg":"成交延迟"' | tail -1 || true
}

cmd_uninstall() {
  require_root
  systemctl disable --now "$RL_SERVICE" 2>/dev/null || true
  rm -f /etc/systemd/system/$RL_SERVICE.service /usr/local/bin/kolcue-relay
  systemctl daemon-reload
  rm -rf "$RL_HOME"
  if [ -f /etc/caddy/kolcue-relay.caddy ]; then
    rm -f /etc/caddy/kolcue-relay.caddy
    sed -i '/kolcue-relay.caddy/d' /etc/caddy/Caddyfile 2>/dev/null || true
    systemctl reload caddy 2>/dev/null || true
  fi
  if [ "${1:-}" = "--purge" ]; then
    rm -rf "$RL_DATA" "$RL_ETC"; userdel "$RL_USER" 2>/dev/null || true
    info "已卸载并删除数据和配置"
  else
    info "已卸载；数据 $RL_DATA 和配置 $RL_ETC 保留（彻底删除：uninstall --purge）"
  fi
}

cmd="${1:-help}"
shift || true
case "$cmd" in
  install) cmd_install "$@" ;;
  update) cmd_update "$@" ;;
  status) cmd_status ;;
  logs) require_root; journalctl -u "$RL_SERVICE" -f -n "${1:-100}" -o cat ;;
  start) require_root; systemctl start "$RL_SERVICE" ;;
  stop) require_root; systemctl stop "$RL_SERVICE" ;;
  restart) require_root; systemctl restart "$RL_SERVICE"; wait_healthy 30 && info "已重启" || die "重启后没有就绪" ;;
  config) require_root; "${EDITOR:-nano}" "$RL_ENV"; echo "修改完成后执行：sudo kolcue-relay restart" ;;
  secret) require_root; print_access ;;
  version) release_version "$(current_release)" ;;
  uninstall) cmd_uninstall "$@" ;;
  help|*) sed -n '2,17p' "$0" ;;
esac
