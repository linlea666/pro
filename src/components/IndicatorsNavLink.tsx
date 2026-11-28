"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

/** 顶部导航的“量化指标”：后台开关打开后才出现（开关在系统设置） */
export function IndicatorsNavLink() {
  const [on, setOn] = useState(false);
  useEffect(() => {
    let alive = true;
    try {
      if (sessionStorage.getItem("sl-indicators") === "1") setOn(true);
    } catch {}
    fetch("/api/indicators/catalog")
      .then((r) => r.json())
      .then((b: { indicators?: { enabled?: boolean }[] }) => {
        const v = !!b.indicators?.some((x) => x.enabled);
        if (!alive) return;
        setOn(v);
        try {
          sessionStorage.setItem("sl-indicators", v ? "1" : "0");
        } catch {}
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);
  if (!on) return null;
  return (
    <Link href="/indicators" className="rounded-lg px-1.5 py-1.5 text-ink-2 sm:px-3 hover:bg-panel-2 hover:text-ink">
      量化<span className="hidden sm:inline">指标</span>
    </Link>
  );
}
