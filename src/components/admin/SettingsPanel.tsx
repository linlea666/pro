"use client";

import { useEffect, useState } from "react";
import { OpinionZonesForm } from "./OpinionZonesForm";
import { btnCls, btnGhost, inputCls } from "./ui";

/** number / boolean settings are edited in the form below; string ones (JSON) have their own editors */
type SettingValue = number | boolean | string;
type Settings = Record<string, { value: SettingValue; default: SettingValue }>;

/** the number / boolean settings only: the main form never re-posts a JSON setting saved by its own editor */
const scalars = (b: Settings) => Object.fromEntries(Object.entries(b).filter(([, v]) => typeof v.value !== "string").map(([k, v]) => [k, v.value as number | boolean]));

type Field = { key: string; label: string; hint: string; unit?: string; kind: "number" | "bool" };

const FIELDS: Field[] = [
  { key: "log.retentionDays", label: "日志保留天数", hint: "超过这个天数的日志每天凌晨自动删除（7–365）", unit: "天", kind: "number" },
  { key: "log.maxDbMB", label: "数据库大小上限", hint: "超过上限时优先删除最旧的“信息 / 调试”级日志，错误日志会保留", unit: "MB", kind: "number" },
  { key: "log.archiveKeepWeeks", label: "日志归档保留周数", hint: "在“日志中心”开启周归档后，超出周数的最旧归档文件会被删除", unit: "周", kind: "number" },
  { key: "backup.keepDaily", label: "自动备份保留份数", hint: "每天自动备份一次数据库，超出份数的最旧备份会被删除", unit: "份", kind: "number" },
];

const RANGE_FIELDS: Field[] = [
  { key: "range.fpKeepDays", label: "逐笔足迹保留天数", hint: "5 分钟 × 价格档的足迹汇总超过这个天数每天删掉（箱体结束时的分档另存，不受影响）；BTC 每天约 1.2 万行（7–400）", unit: "天", kind: "number" },
  { key: "range.fpBackfillDays", label: "逐笔归档往回补", hint: "后台子进程从币安公开归档往回补这么多天（一天约 40 MB 下载、几秒 CPU，低优先级）；0 = 只收实时（0–365）", unit: "天", kind: "number" },
];

const RATE_FIELDS: Field[] = [
  { key: "rate.publicPerMin", label: "公开接口限流", hint: "同一个 IP 每分钟最多请求分析、多周期、K 线、总览接口各多少次；超出返回“请求太频繁”（10–1000）", unit: "次/分钟", kind: "number" },
  { key: "rate.replayPerMin", label: "时光机回放限流", hint: "回放需要现场计算，比普通分析耗资源，单独限流（2–300）", unit: "次/分钟", kind: "number" },
];

export function SettingsPanel() {
  const [s, setS] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<Record<string, number | boolean>>({});
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetch("/api/admin/settings")
      .then((r) => r.json())
      .then((b: Settings) => {
        setS(b);
        setDraft(scalars(b));
      });
  }, []);

  const save = async () => {
    setBusy(true);
    setMsg(null);
    const r = await fetch("/api/admin/settings", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(draft) });
    const b = await r.json();
    setBusy(false);
    if (!r.ok) return setMsg({ ok: false, text: b.error });
    setS(b);
    setMsg({ ok: true, text: "已保存" });
  };

  const maintenance = async (action: "backup" | "cleanup") => {
    setBusy(true);
    setMsg(null);
    const r = await fetch("/api/admin/maintenance", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action }) });
    const b = await r.json();
    setBusy(false);
    setMsg({ ok: r.ok, text: b.message ?? b.error });
  };

  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold">系统设置</h1>
      {msg && <p className={`rounded-lg px-3 py-2 text-[13px] ${msg.ok ? "bg-up-soft text-up" : "bg-down-soft text-down"}`}>{msg.text}</p>}

      <section className="card p-4">
        <h2 className="mb-3 text-[15px] font-semibold">日志、备份与限流</h2>
        {!s ? (
          <div className="h-32 animate-pulse rounded bg-panel-2" />
        ) : (
          <div className="space-y-4">
            {FIELDS.map((f) => (
              <FieldRow key={f.key} f={f} s={s} draft={draft} setDraft={setDraft} />
            ))}
            <h3 className="border-t border-line pt-4 text-sm font-semibold">接口限流</h3>
            {RATE_FIELDS.map((f) => (
              <FieldRow key={f.key} f={f} s={s} draft={draft} setDraft={setDraft} />
            ))}
            <label className="flex cursor-pointer items-start gap-2 text-sm">
              <input type="checkbox" className="mt-1" checked={Boolean(draft["precompute.enabled"])} onChange={(e) => setDraft({ ...draft, "precompute.enabled": e.target.checked })} />
              <span>
                后台预计算
                <span className="block text-xs text-ink-3">每分钟提前算好所有币种和周期的分析，访问时直接读取结果。服务器配置很低（单核）时可以关闭。</span>
              </span>
            </label>
            <h3 className="border-t border-line pt-4 text-sm font-semibold">震荡智能（量化指标）</h3>
            <label className="flex cursor-pointer items-start gap-2 text-sm">
              <input type="checkbox" className="mt-1" checked={Boolean(draft["range.enabled"])} onChange={(e) => setDraft({ ...draft, "range.enabled": e.target.checked })} />
              <span>
                开启震荡智能后台计算
                <span className="block text-xs text-ink-3">每根 1 小时 / 4 小时 / 日线收盘后推进 BTC、ETH 的箱体和预警（关掉页面也照算）；BTC 另开逐笔采集（WebSocket，内存里只留当前 5 分钟），归档回补放低优先级子进程。顶部导航的“量化指标”只在开启后出现。</span>
              </span>
            </label>
            {RANGE_FIELDS.map((f) => (
              <FieldRow key={f.key} f={f} s={s} draft={draft} setDraft={setDraft} />
            ))}
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-1" checked={Boolean(draft["scenario.email"])} onChange={(e) => setDraft({ ...draft, "scenario.email": e.target.checked })} />
              <span>博主预案 · BTC 小时形态邮件<span className="block text-xs text-ink-3">使用「邮件与告警」的 SMTP 和收件人。开启后，首次试高形态及重新试高后的形态在小时收盘后通知。</span></span>
            </label>
            <div className="flex flex-wrap gap-2 border-t border-line pt-4">
              <button className={btnCls} disabled={busy} onClick={save}>保存设置</button>
              <button className={btnGhost} disabled={busy} onClick={() => maintenance("backup")}>立即备份数据库</button>
              <button className={btnGhost} disabled={busy} onClick={() => maintenance("cleanup")}>立即清理过期日志</button>
            </div>
          </div>
        )}
      </section>

      {s && <OpinionZonesForm value={String(s["spot.opinionZones"]?.value ?? "")} fallback={String(s["spot.opinionZones"]?.default ?? "")} onSaved={(b) => setS(b as Settings)} />}
      <MailForm />
      <WatchAlertForm />
      <FlowAlertForm />
      <RangeAlertForm />
      <PasswordForm />
    </div>
  );
}

type WatchAlertConfig = { enabled: boolean; coins: string[]; turned: boolean; falling: boolean; impulse?: boolean; to: string[]; dailyCap: number; siteUrl: string };
type WatchAlertBody = { config: WatchAlertConfig; coins: string[]; mailTo: string[] };

/** Watch alerts by mail: which coins, which states, who gets them; uses the SMTP settings above. */
function WatchAlertForm() {
  const [b, setB] = useState<WatchAlertBody | null>(null);
  const [form, setForm] = useState({ enabled: false, coins: [] as string[], turned: true, falling: false, impulse: false, to: "", dailyCap: 20, siteUrl: "" });
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = (x: WatchAlertBody) => {
    setB(x);
    const c = x.config;
    setForm({ enabled: c.enabled, coins: c.coins, turned: c.turned, falling: c.falling, impulse: !!c.impulse, to: c.to.join("\n"), dailyCap: c.dailyCap, siteUrl: c.siteUrl || (typeof window !== "undefined" ? window.location.origin : "") });
  };
  useEffect(() => {
    fetch("/api/admin/watch-alert")
      .then((r) => r.json())
      .then(load);
  }, []);

  const post = async (action: "save" | "test") => {
    setBusy(true);
    setMsg(null);
    const r = await fetch("/api/admin/watch-alert", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, ...form }) });
    const x = await r.json();
    setBusy(false);
    if (!r.ok) return setMsg({ ok: false, text: x.error });
    if (action === "save") load(x);
    setMsg({ ok: true, text: x.message });
  };

  const set = (k: keyof typeof form, v: unknown) => setForm({ ...form, [k]: v });
  const toggleCoin = (id: string) => set("coins", form.coins.includes(id) ? form.coins.filter((x) => x !== id) : [...form.coins, id]);
  const row = "grid gap-2 sm:grid-cols-[200px_1fr] sm:items-center";
  return (
    <section className="card p-4">
      <h2 className="mb-1 text-[15px] font-semibold">盯盘邮件提醒</h2>
      <p className="mb-3 text-xs text-ink-3">
        每根 15 分钟 K 线收盘后约 20 秒，服务器把选中的币都算一遍实时盯盘；出现“已转强 / 已转弱”时发邮件，写明关键位、入场参考、止损和按止损算的仓位。同一次转强只发一封，同一根 K 线收盘时几个币一起触发合成一封。刚开启时的第一轮只记下当前状态，不发信。用上面“邮件与告警”的 SMTP 设置。
      </p>
      {!b ? (
        <div className="h-32 animate-pulse rounded bg-panel-2" />
      ) : (
        <div className="space-y-3">
          <div className={row}>
            <span className="text-sm">提醒哪些情况</span>
            <div className="space-y-1 text-sm">
              <label className="flex cursor-pointer items-center gap-2">
                <input type="checkbox" checked={form.turned} onChange={(e) => set("turned", e.target.checked)} />
                已转强（做多一侧）/ 已转弱（做空一侧）
              </label>
              <label className="flex cursor-pointer items-start gap-2">
                <input type="checkbox" className="mt-1" checked={form.falling} onChange={(e) => set("falling", e.target.checked)} />
                <span>
                  别接：碰到 / 跌破关键位后还在创新低（新高）
                  <span className="block text-xs text-ink-3">默认关：碰到之后往往还会继续走，邮件会多不少，也不是该动手的时候。</span>
                </span>
              </label>
              <label className="flex cursor-pointer items-start gap-2">
                <input type="checkbox" className="mt-1" checked={form.impulse} onChange={(e) => set("impulse", e.target.checked)} />
                <span>
                  放量冲击（别逆着做）：1 小时收盘 12 小时内走了 5 倍 ATR 以上、成交量 1.5 倍以上
                  <span className="block text-xs text-ink-3">默认关：只提醒别摸顶做空 / 别接飞刀做多（E41：反着做每笔比随机差 0.14R），不是入场信号；BTC 最近一年大约每月 5 次（2020 年起每月约 6–7 次）。</span>
                </span>
              </label>
            </div>
          </div>
          <div className={row}>
            <span className="text-sm">盯哪些币</span>
            <div>
              <div className="flex flex-wrap gap-1.5">
                {b.coins.map((id) => (
                  <button key={id} type="button" className="chip" data-active={form.coins.includes(id)} onClick={() => toggleCoin(id)}>{id}</button>
                ))}
              </div>
              <span className="mt-1 block text-xs text-ink-3">{form.coins.length ? `已选 ${form.coins.length} 个` : "一个都不选 = 网站上显示的全部币"}</span>
            </div>
          </div>
          <div className={row}>
            <label className="text-sm" htmlFor="wa-to">收件邮箱</label>
            <textarea id="wa-to" rows={2} className={inputCls} placeholder={b.mailTo.length ? `留空 = 告警收件人（${b.mailTo.join("、")}）` : "每行一个，最多 10 个"} value={form.to} onChange={(e) => set("to", e.target.value)} />
          </div>
          <div className={row}>
            <label className="text-sm" htmlFor="wa-cap">每天最多</label>
            <div className="flex items-center gap-2">
              <input id="wa-cap" type="number" className={`${inputCls} max-w-24`} value={form.dailyCap} onChange={(e) => set("dailyCap", Math.round(+e.target.value))} />
              <span className="text-xs text-ink-3">封（北京时间按天算，1–200）</span>
            </div>
          </div>
          <div className={row}>
            <label className="text-sm" htmlFor="wa-url">网站地址（邮件里的链接）</label>
            <input id="wa-url" className={inputCls} placeholder="例如 http://1.2.3.4:3000，留空不带链接" value={form.siteUrl} onChange={(e) => set("siteUrl", e.target.value)} />
          </div>
          <label className="flex cursor-pointer items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={form.enabled} onChange={(e) => set("enabled", e.target.checked)} />
            <span>
              开启盯盘邮件提醒
              <span className="block text-xs text-ink-3">转强只看已收盘的 15 分钟 K 线，从走出来到收到邮件最多约 15 分钟，再加上邮件投递的时间。</span>
            </span>
          </label>
          {msg && <p className={`rounded-lg px-3 py-2 text-[13px] ${msg.ok ? "bg-up-soft text-up" : "bg-down-soft text-down"}`}>{msg.text}</p>}
          <div className="flex flex-wrap gap-2 border-t border-line pt-4">
            <button className={btnCls} disabled={busy} onClick={() => post("save")}>保存盯盘提醒</button>
            <button className={btnGhost} disabled={busy} onClick={() => post("test")}>发一封测试提醒</button>
          </div>
          <p className="text-xs text-ink-3">测试提醒按当前表单发，不会保存，内容是选中各币现在的盯盘状态。</p>
        </div>
      )}
    </section>
  );
}

type FlowAlertConfig = { enabled: boolean; first: boolean; confirm: boolean; firstMin: number; confirmSum: number; minPrior: number; to: string[] };
type FlowAlertBody = { config: FlowAlertConfig; mailTo: string[] };

/** ETF 流向提醒：连续流出后转流入（或反过来）、转向后连续 2 / 3 天；门槛按万美元填。 */
function FlowAlertForm() {
  const [b, setB] = useState<FlowAlertBody | null>(null);
  const [form, setForm] = useState({ enabled: false, first: true, confirm: true, firstMin: 5000, confirmSum: 10000, minPrior: 3, to: "" });
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = (x: FlowAlertBody) => {
    setB(x);
    const c = x.config;
    setForm({ enabled: c.enabled, first: c.first, confirm: c.confirm, firstMin: Math.round(c.firstMin / 1e4), confirmSum: Math.round(c.confirmSum / 1e4), minPrior: c.minPrior, to: c.to.join("\n") });
  };
  useEffect(() => {
    fetch("/api/admin/flow-alert")
      .then((r) => r.json())
      .then(load);
  }, []);

  const post = async (action: "save" | "test") => {
    setBusy(true);
    setMsg(null);
    const r = await fetch("/api/admin/flow-alert", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action, ...form, firstMin: form.firstMin * 1e4, confirmSum: form.confirmSum * 1e4 }),
    });
    const x = await r.json();
    setBusy(false);
    if (!r.ok) return setMsg({ ok: false, text: x.error });
    if (action === "save") load(x);
    setMsg({ ok: true, text: x.message });
  };

  const set = (k: keyof typeof form, v: unknown) => setForm({ ...form, [k]: v });
  const row = "grid gap-2 sm:grid-cols-[200px_1fr] sm:items-center";
  return (
    <section className="card p-4">
      <h2 className="mb-1 text-[15px] font-semibold">ETF 流向提醒</h2>
      <p className="mb-3 text-xs text-ink-3">
        美国现货比特币 ETF 连续净流出几天后转为净流入（或反过来）时发邮件，写明之前连续几天、合计多少、分基金、BTC 从那天收盘到现在走了多少、今天的盘前雷达，以及历史上同类转向之后的涨跌。数字要等美股收盘后公布，本站一般在北京时间 18:00–20:00 拿到前一个交易日，邮件比流入发生晚近一天。净流入在 ±2,000 万美元以内的日子算持平，不打断连续天数。
      </p>
      {!b ? (
        <div className="h-32 animate-pulse rounded bg-panel-2" />
      ) : (
        <div className="space-y-3">
          <div className={row}>
            <span className="text-sm">提醒哪些情况</span>
            <div className="space-y-1 text-sm">
              <label className="flex cursor-pointer items-start gap-2">
                <input type="checkbox" className="mt-1" checked={form.first} onChange={(e) => set("first", e.target.checked)} />
                <span>
                  转向第一天：之前连续流出（流入）后，第一次净流入（流出）达到门槛
                  <span className="block text-xs text-ink-3">2024-01 起按默认门槛：转流入约每年 11 次，转流出约每年 16 次。</span>
                </span>
              </label>
              <label className="flex cursor-pointer items-start gap-2">
                <input type="checkbox" className="mt-1" checked={form.confirm} onChange={(e) => set("confirm", e.target.checked)} />
                <span>
                  连续第 2 / 3 天（重点）：转向后连续 2 天、3 天同向，合计达到门槛，各发一封
                  <span className="block text-xs text-ink-3">比第一天更说明方向真的变了；按默认门槛每个方向每年约 6–10 次。</span>
                </span>
              </label>
            </div>
          </div>
          <div className={row}>
            <label className="text-sm" htmlFor="fa-prior">之前至少连续</label>
            <div className="flex items-center gap-2">
              <input id="fa-prior" type="number" className={`${inputCls} max-w-24`} value={form.minPrior} onChange={(e) => set("minPrior", Math.round(+e.target.value))} />
              <span className="text-xs text-ink-3">个交易日反方向（2–10，默认 3）</span>
            </div>
          </div>
          <div className={row}>
            <label className="text-sm" htmlFor="fa-first">转向第一天至少</label>
            <div className="flex items-center gap-2">
              <input id="fa-first" type="number" className={`${inputCls} max-w-32`} value={form.firstMin} onChange={(e) => set("firstMin", Math.round(+e.target.value))} />
              <span className="text-xs text-ink-3">万美元（默认 5,000 万；≥ 1 亿在邮件里标“大额”）</span>
            </div>
          </div>
          <div className={row}>
            <label className="text-sm" htmlFor="fa-sum">连续 2 / 3 天合计至少</label>
            <div className="flex items-center gap-2">
              <input id="fa-sum" type="number" className={`${inputCls} max-w-32`} value={form.confirmSum} onChange={(e) => set("confirmSum", Math.round(+e.target.value))} />
              <span className="text-xs text-ink-3">万美元（默认 1 亿）</span>
            </div>
          </div>
          <div className={row}>
            <label className="text-sm" htmlFor="fa-to">收件邮箱</label>
            <textarea id="fa-to" rows={2} className={inputCls} placeholder={b.mailTo.length ? `留空 = 告警收件人（${b.mailTo.join("、")}）` : "每行一个，最多 10 个"} value={form.to} onChange={(e) => set("to", e.target.value)} />
          </div>
          <label className="flex cursor-pointer items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={form.enabled} onChange={(e) => set("enabled", e.target.checked)} />
            <span>
              开启 ETF 流向提醒
              <span className="block text-xs text-ink-3">只描述资金方向变了，不是买卖信号：E48 里转向之后 1–30 天 BTC 的涨跌和所有日子没有可证明的差别。邮件里的链接用上面盯盘提醒填的网站地址。</span>
            </span>
          </label>
          {msg && <p className={`rounded-lg px-3 py-2 text-[13px] ${msg.ok ? "bg-up-soft text-up" : "bg-down-soft text-down"}`}>{msg.text}</p>}
          <div className="flex flex-wrap gap-2 border-t border-line pt-4">
            <button className={btnCls} disabled={busy} onClick={() => post("save")}>保存 ETF 流向提醒</button>
            <button className={btnGhost} disabled={busy} onClick={() => post("test")}>发一封测试提醒</button>
          </div>
          <p className="text-xs text-ink-3">测试提醒按当前表单发，不会保存，内容是历史上最近一次符合条件的转向。</p>
        </div>
      )}
    </section>
  );
}

type MailConfig = { host: string; port: number; security: "ssl" | "starttls" | "none"; user: string; to: string[]; alertsEnabled: boolean; hasPass: boolean };

const SECURITY: { value: MailConfig["security"]; label: string; port: number }[] = [
  { value: "ssl", label: "SSL/TLS（推荐，通常 465 端口）", port: 465 },
  { value: "starttls", label: "STARTTLS（通常 587 端口）", port: 587 },
  { value: "none", label: "不加密（不推荐）", port: 25 },
];

/** SMTP settings for alert mails; the password is write-only. */
function MailForm() {
  const [c, setC] = useState<MailConfig | null>(null);
  const [canEncrypt, setCanEncrypt] = useState(true);
  const [form, setForm] = useState({ host: "", port: 465, security: "ssl" as MailConfig["security"], user: "", pass: "", to: "", alertsEnabled: false });
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = (b: { config: MailConfig; canEncrypt: boolean }) => {
    setC(b.config);
    setCanEncrypt(b.canEncrypt);
    setForm({ host: b.config.host, port: b.config.port, security: b.config.security, user: b.config.user, pass: "", to: b.config.to.join("\n"), alertsEnabled: b.config.alertsEnabled });
  };
  useEffect(() => {
    fetch("/api/admin/mail")
      .then((r) => r.json())
      .then(load);
  }, []);

  const post = async (action: "save" | "test") => {
    setBusy(true);
    setMsg(null);
    const r = await fetch("/api/admin/mail", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, ...form }) });
    const b = await r.json();
    setBusy(false);
    if (!r.ok) return setMsg({ ok: false, text: b.error });
    if (action === "save") load(b);
    setMsg({ ok: true, text: b.message });
  };

  const set = (k: keyof typeof form, v: string | number | boolean) => setForm({ ...form, [k]: v });
  const row = "grid gap-2 sm:grid-cols-[200px_1fr] sm:items-center";
  return (
    <section className="card p-4">
      <h2 className="mb-1 text-[15px] font-semibold">邮件与告警</h2>
      <p className="mb-3 text-xs text-ink-3">
        数据源全部失败或切换、K 线出现缺口、定时任务连续失败、AI 调用失败或额度用完、数据库接近上限时，发邮件给下面的收件人。同一类告警 30 分钟内只发一封，另外每天发一封摘要。
      </p>
      {!c ? (
        <div className="h-40 animate-pulse rounded bg-panel-2" />
      ) : (
        <div className="space-y-3">
          {!canEncrypt && <p className="rounded-lg bg-down-soft px-3 py-2 text-[13px] text-down">服务器没有配置 MASTER_KEY，无法加密保存授权码。请在配置文件中设置后重启。</p>}
          <div className={row}>
            <label className="text-sm" htmlFor="mail-host">SMTP 服务器</label>
            <input id="mail-host" className={inputCls} placeholder="例如 smtp.qq.com、smtp.163.com" value={form.host} onChange={(e) => set("host", e.target.value)} />
          </div>
          <div className={row}>
            <label className="text-sm" htmlFor="mail-security">连接方式与端口</label>
            <div className="flex gap-2">
              <select
                id="mail-security"
                className={inputCls}
                value={form.security}
                onChange={(e) => {
                  const s = SECURITY.find((x) => x.value === e.target.value)!;
                  setForm({ ...form, security: s.value, port: s.port });
                }}
              >
                {SECURITY.map((x) => (
                  <option key={x.value} value={x.value}>{x.label}</option>
                ))}
              </select>
              <input aria-label="端口" type="number" className={`${inputCls} max-w-24`} value={form.port} onChange={(e) => set("port", Math.round(+e.target.value))} />
            </div>
          </div>
          <div className={row}>
            <label className="text-sm" htmlFor="mail-user">发件邮箱 / 登录账号</label>
            <input id="mail-user" className={inputCls} autoComplete="off" placeholder="name@qq.com" value={form.user} onChange={(e) => set("user", e.target.value)} />
          </div>
          <div className={row}>
            <label className="text-sm" htmlFor="mail-pass">邮箱授权码</label>
            <div>
              <input id="mail-pass" type="password" className={inputCls} autoComplete="new-password" placeholder={c.hasPass ? "已保存（留空表示不修改）" : "在邮箱设置里开启 SMTP 后获得，不是登录密码"} value={form.pass} onChange={(e) => set("pass", e.target.value)} />
            </div>
          </div>
          <div className={row}>
            <label className="text-sm" htmlFor="mail-to">告警收件邮箱</label>
            <textarea id="mail-to" rows={2} className={inputCls} placeholder="每行一个，最多 10 个" value={form.to} onChange={(e) => set("to", e.target.value)} />
          </div>
          <label className="flex cursor-pointer items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={form.alertsEnabled} onChange={(e) => set("alertsEnabled", e.target.checked)} />
            <span>
              开启告警邮件
              <span className="block text-xs text-ink-3">建议先“发送测试邮件”确认能收到，再开启。</span>
            </span>
          </label>
          {msg && <p className={`rounded-lg px-3 py-2 text-[13px] ${msg.ok ? "bg-up-soft text-up" : "bg-down-soft text-down"}`}>{msg.text}</p>}
          <div className="flex flex-wrap gap-2 border-t border-line pt-4">
            <button className={btnCls} disabled={busy} onClick={() => post("save")}>保存邮件配置</button>
            <button className={btnGhost} disabled={busy} onClick={() => post("test")}>发送测试邮件</button>
          </div>
          <p className="text-xs text-ink-3">测试邮件使用当前表单的内容，不会保存。授权码留空时使用已保存的授权码。阿里云等云服务器通常封禁 25 端口，请用 465 或 587。</p>
        </div>
      )}
    </section>
  );
}

function FieldRow({ f, s, draft, setDraft }: { f: Field; s: Settings; draft: Record<string, number | boolean>; setDraft: (d: Record<string, number | boolean>) => void }) {
  return (
    <div className="grid gap-2 sm:grid-cols-[200px_160px_1fr] sm:items-center">
      <label className="text-sm" htmlFor={f.key}>{f.label}</label>
      <div className="flex items-center gap-2">
        <input id={f.key} type="number" className={inputCls} value={Number(draft[f.key])} onChange={(e) => setDraft({ ...draft, [f.key]: Math.round(+e.target.value) })} />
        <span className="whitespace-nowrap text-xs text-ink-3">{f.unit}</span>
      </div>
      <div className="text-xs text-ink-3">
        {f.hint} · 默认 {String(s[f.key].default)}
        {draft[f.key] !== s[f.key].default && (
          <button className="ml-2 text-accent" onClick={() => setDraft({ ...draft, [f.key]: s[f.key].default as number })}>
            恢复默认
          </button>
        )}
      </div>
    </div>
  );
}

function PasswordForm() {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (next !== confirm) return setMsg({ ok: false, text: "两次输入的新密码不一致" });
    const r = await fetch("/api/admin/password", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ current, next }) });
    const b = await r.json();
    setMsg({ ok: r.ok, text: r.ok ? "密码已修改，其他设备上的登录已退出" : b.error });
    if (r.ok) {
      setCurrent("");
      setNext("");
      setConfirm("");
    }
  };

  return (
    <section className="card p-4">
      <h2 className="mb-3 text-[15px] font-semibold">修改管理员密码</h2>
      <form onSubmit={submit} className="grid max-w-md gap-3">
        <input className={inputCls} type="password" placeholder="当前密码" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" />
        <input className={inputCls} type="password" placeholder="新密码（至少 12 位，包含字母和数字）" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" />
        <input className={inputCls} type="password" placeholder="再次输入新密码" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" />
        {msg && <p className={`text-[13px] ${msg.ok ? "text-up" : "text-down"}`}>{msg.text}</p>}
        <button className={`${btnCls} w-fit`}>修改密码</button>
      </form>
      <p className="mt-3 text-xs text-ink-3">忘记密码时，在服务器上执行 <code>sudo signallight admin</code> 重置。</p>
    </section>
  );
}

type RangeAlertConfig = { enabled: boolean; coins: string[]; tfs: string[]; formed: boolean; warn: boolean; breakout: boolean; invalid: boolean; to: string[]; dailyCap: number; siteUrl: string };
type RangeAlertBody = { config: RangeAlertConfig; coins: string[]; tfs: string[]; mailTo: string[] };
const RANGE_TF_NAME: Record<string, string> = { "1h": "1 小时", "4h": "4 小时", "1d": "日线" };

/** 震荡智能邮件提醒：成箱 / 方向明确 / 收盘突破，按周期收盘发；用上面的 SMTP */
function RangeAlertForm() {
  const [b, setB] = useState<RangeAlertBody | null>(null);
  const [form, setForm] = useState({ enabled: false, coins: ["BTC"], tfs: ["4h", "1d"], formed: true, warn: true, breakout: true, invalid: false, to: "", dailyCap: 10, siteUrl: "" });
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const load = (x: RangeAlertBody) => {
    setB(x);
    const c = x.config;
    setForm({ ...c, to: c.to.join("\n"), siteUrl: c.siteUrl || (typeof window !== "undefined" ? window.location.origin : "") });
  };
  useEffect(() => {
    fetch("/api/admin/range-alert")
      .then((r) => r.json())
      .then(load);
  }, []);
  const post = async (action: "save" | "test") => {
    setBusy(true);
    setMsg(null);
    const r = await fetch("/api/admin/range-alert", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, ...form }) });
    const x = await r.json();
    setBusy(false);
    if (!r.ok) return setMsg({ ok: false, text: x.error });
    if (action === "save") load(x);
    setMsg({ ok: true, text: x.message });
  };
  const set = (k: keyof typeof form, v: unknown) => setForm({ ...form, [k]: v });
  const flip = (k: "coins" | "tfs", id: string) => set(k, form[k].includes(id) ? form[k].filter((x) => x !== id) : [...form[k], id]);
  const row = "grid gap-2 sm:grid-cols-[200px_1fr] sm:items-center";
  const kinds: [keyof typeof form, string, string][] = [
    ["formed", "新箱体形成", "上沿、下沿、中轴、振幅"],
    ["warn", "方向变明确（首次冻结预警：倾向上破 / 下破）", "蓄势分、有效期到哪根、收盘确认价、用的是逐笔足迹（J0）还是 K 线主动买入量（J0t）"],
    ["breakout", "收盘上破 / 跌破箱体", "旧边界、突破幅度、回踩观察价、失效条件"],
    ["invalid", "预警观察取消、突破后失效", "默认关：只是状态变化"],
  ];
  return (
    <section className="card p-4">
      <h2 className="mb-1 text-[15px] font-semibold">震荡智能邮件提醒</h2>
      <p className="mb-3 text-xs text-ink-3">
        选中的周期收盘后（BTC 等逐笔足迹落库，约 1–3 分钟）发出。同一事件只发一次，同一轮几条合成一封；刚开启的第一轮只记录不发；补算出来的旧事件不发。要先在上面打开“震荡智能后台计算”。都是研究信号，不构成开仓信号。
      </p>
      {!b ? (
        <div className="h-32 animate-pulse rounded bg-panel-2" />
      ) : (
        <div className="space-y-3">
          <div className={row}>
            <span className="text-sm">提醒哪些情况</span>
            <div className="space-y-1 text-sm">
              {kinds.map(([k, name, hint]) => (
                <label key={k} className="flex cursor-pointer items-start gap-2">
                  <input type="checkbox" className="mt-1" checked={Boolean(form[k])} onChange={(e) => set(k, e.target.checked)} />
                  <span>
                    {name}
                    <span className="block text-xs text-ink-3">{hint}</span>
                  </span>
                </label>
              ))}
            </div>
          </div>
          <div className={row}>
            <span className="text-sm">币 / 周期</span>
            <div className="flex flex-wrap gap-1.5">
              {b.coins.map((id) => (
                <button key={id} type="button" className="chip" data-active={form.coins.includes(id)} onClick={() => flip("coins", id)}>{id}</button>
              ))}
              <span className="mx-1 text-ink-3">·</span>
              {b.tfs.map((id) => (
                <button key={id} type="button" className="chip" data-active={form.tfs.includes(id)} onClick={() => flip("tfs", id)}>{RANGE_TF_NAME[id] ?? id}</button>
              ))}
            </div>
          </div>
          <div className={row}>
            <label className="text-sm" htmlFor="ra-to">收件邮箱</label>
            <textarea id="ra-to" rows={2} className={inputCls} placeholder={b.mailTo.length ? `留空 = 告警收件人（${b.mailTo.join("、")}）` : "每行一个，最多 10 个"} value={form.to} onChange={(e) => set("to", e.target.value)} />
          </div>
          <div className={row}>
            <label className="text-sm" htmlFor="ra-cap">每天最多</label>
            <div className="flex items-center gap-2">
              <input id="ra-cap" type="number" className={`${inputCls} max-w-24`} value={form.dailyCap} onChange={(e) => set("dailyCap", Math.round(+e.target.value))} />
              <span className="text-xs text-ink-3">封（北京时间按天算，1–100）</span>
            </div>
          </div>
          <div className={row}>
            <label className="text-sm" htmlFor="ra-url">网站地址（邮件里的链接）</label>
            <input id="ra-url" className={inputCls} placeholder="例如 http://1.2.3.4:3000，留空不带链接" value={form.siteUrl} onChange={(e) => set("siteUrl", e.target.value)} />
          </div>
          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <input type="checkbox" checked={form.enabled} onChange={(e) => set("enabled", e.target.checked)} />
            开启震荡智能邮件提醒
          </label>
          {msg && <p className={`rounded-lg px-3 py-2 text-[13px] ${msg.ok ? "bg-up-soft text-up" : "bg-down-soft text-down"}`}>{msg.text}</p>}
          <div className="flex flex-wrap gap-2 border-t border-line pt-4">
            <button className={btnCls} disabled={busy} onClick={() => post("save")}>保存震荡智能提醒</button>
            <button className={btnGhost} disabled={busy} onClick={() => post("test")}>发一封测试提醒</button>
          </div>
        </div>
      )}
    </section>
  );
}
