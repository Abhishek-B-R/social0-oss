import { useId, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import Link from "@/components/AppLink";
import { ToolHero } from "@/components/landing/ToolHero";
import { MarketingPageLayout } from "@/components/landing/MarketingPageLayout";
import { SeoHead } from "@/components/seo/SeoHead";
import { useSession } from "@/lib/auth-client";
import { signInUrl } from "@/lib/sign-in-url";
import { absoluteUrl } from "@/lib/seo";
import { databullGoal } from "@/lib/databull";
import { postEverywhere } from "@/lib/tool-handoff";
import { useToolDraft } from "@/lib/use-tool-draft";
import { PLATFORM_CHAR_LIMITS, postCharCount } from "@/lib/platform-limits";
import { FREE_TOOLS_PATH, postPreviewPath } from "@/lib/content/free-tools";
import { MULTI_POSTER_SAMPLE, STANDALONE_TOOLS, freeToolPath } from "@/lib/content/free-tools-standalone";
import { cn } from "@/lib/utils";

const NETWORKS = [
  { id: "twitter_x", label: "X" },
  { id: "linkedin", label: "LinkedIn" },
  { id: "instagram", label: "Instagram" },
  { id: "facebook", label: "Facebook" },
  { id: "threads", label: "Threads" },
  { id: "tiktok", label: "TikTok" },
  { id: "youtube", label: "YouTube" },
  { id: "pinterest", label: "Pinterest" },
  { id: "bluesky", label: "Bluesky" },
] as const;

type NetworkId = (typeof NETWORKS)[number]["id"];

/** One post checked against all 9 networks at once; `focus` puts one network first. */
export default function MultiPosterPage({ slug, focus, keywords }: { slug: string; focus?: NetworkId; keywords: string[] }) {
  const T = STANDALONE_TOOLS.find((t) => t.slug === slug)!;
  const { data: session } = useSession();
  const navigate = useNavigate();
  const [text, setText] = useState(MULTI_POSTER_SAMPLE);
  useToolDraft<string>(T.slug, text, setText);
  const [off, setOff] = useState<Set<NetworkId>>(new Set());
  const textId = useId();

  const ordered = useMemo(
    () => (focus ? [...NETWORKS].sort((a, b) => Number(b.id === focus) - Number(a.id === focus)) : [...NETWORKS]),
    [focus],
  );
  const rows = ordered.map((n) => {
    const limit = PLATFORM_CHAR_LIMITS[n.id];
    const count = postCharCount(text, n.id);
    return { ...n, limit, count, over: count > limit, on: !off.has(n.id) };
  });
  const selected = rows.filter((r) => r.on);
  const tooLong = selected.filter((r) => r.over).map((r) => r.label);

  const toggle = (id: NetworkId) =>
    setOff((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const post = () => {
    databullGoal("free_tool_cta", { tool: T.slug });
    void postEverywhere({ text, from: T.slug }, !!session?.user, navigate, signInUrl);
  };
  const path = freeToolPath(T.slug);

  return (
    <MarketingPageLayout signedIn={!!session?.user}>
      <SeoHead title={T.metaTitle} description={T.metaDescription} path={path} canonical={absoluteUrl(path)} keywords={keywords} />
      <div className="mx-auto flex w-full max-w-[1120px] flex-col gap-8 px-4 py-10 sm:px-6 lg:px-8">
        <nav className="text-[12px] text-muted-foreground" aria-label="Breadcrumb">
          <Link href="/" className="hover:underline">Social0</Link> ›{" "}
          <Link href={FREE_TOOLS_PATH} className="hover:underline">Free tools</Link> › {T.name}
        </nav>

        <ToolHero title={T.name} intro={T.intro} />

        <div className="flex flex-col gap-4">
          <div className="flex min-w-0 flex-col gap-3 rounded-2xl border border-border bg-card p-4 sm:p-5">
            <div className="flex items-baseline justify-between gap-3">
              <label htmlFor={textId} className="text-[14px] font-semibold">Your post</label>
              <span className="font-mono text-[12px] tabular-nums text-muted-foreground">{[...text].length} characters</span>
            </div>
            <textarea id={textId} value={text} onChange={(e) => setText(e.target.value)} rows={6}
              className="w-full resize-y rounded-xl border border-border bg-background px-3.5 py-3 text-[15px] leading-relaxed focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50" />
            <div className="flex flex-wrap items-center gap-3">
              <button type="button" onClick={post} disabled={selected.length === 0}
                className="inline-flex items-center rounded-lg bg-emerald-500 px-4 py-2.5 text-[14px] font-bold text-emerald-950 hover:bg-emerald-400 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50 focus-visible:ring-offset-2">
                Post to {selected.length} {selected.length === 1 ? "network" : "networks"} free →
              </button>
              <span className="text-[13px] text-muted-foreground" aria-live="polite">
                {selected.length - tooLong.length} ready{tooLong.length ? ` · too long for ${tooLong.join(", ")}` : ""}
              </span>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3" role="group" aria-label="Networks">
            {rows.map((r) => (
              <button key={r.id} type="button" aria-pressed={r.on} onClick={() => toggle(r.id)}
                className={cn(
                  "flex min-w-0 flex-col gap-2 rounded-xl border bg-card p-3 text-left transition-opacity focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50",
                  r.id === focus ? "border-foreground/40" : "border-border",
                  r.on ? "" : "opacity-45",
                )}>
                <span className="flex items-center justify-between gap-2">
                  <b className="text-[14px]">{r.label}</b>
                  <span className={cn("rounded-md px-2 py-0.5 text-[12px] font-semibold",
                    r.over ? "bg-red-500/10 text-red-600 dark:text-red-400" : "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400")}>
                    {r.over ? `${r.count - r.limit} over` : "Fits"}
                  </span>
                </span>
                <span className="h-1 overflow-hidden rounded bg-border" aria-hidden>
                  <span className={cn("block h-full", r.over ? "bg-red-500" : "bg-emerald-500")} style={{ width: `${Math.min(100, (r.count / r.limit) * 100)}%` }} />
                </span>
                <span className="line-clamp-3 whitespace-pre-wrap break-words text-[13px] text-muted-foreground">{text}</span>
                <span className="font-mono text-[12px] tabular-nums text-muted-foreground">
                  {r.count.toLocaleString()} / {r.limit.toLocaleString()}{r.on ? "" : " · off"}
                </span>
              </button>
            ))}
          </div>
          <p className="text-[12px] text-muted-foreground">Tap a network to leave it out. X counts links as 23 characters and emoji as 2, like X does.</p>
        </div>

        <section className="grid gap-8 md:grid-cols-3">
          <div>
            <h2 className="mb-2 font-serif text-[24px] font-bold">How to use it</h2>
            <ol className="list-decimal space-y-1 pl-5 text-[14px] text-muted-foreground">
              {T.howTo.map((h) => <li key={h}>{h}</li>)}
            </ol>
          </div>
          <div>
            <h2 className="mb-2 font-serif text-[24px] font-bold">Good to know</h2>
            <ul className="list-disc space-y-1 pl-5 text-[14px] text-muted-foreground">
              {T.notes.map((n) => <li key={n}>{n}</li>)}
            </ul>
          </div>
          <div>
            <h2 className="mb-2 font-serif text-[24px] font-bold">More free tools</h2>
            <div className="flex flex-wrap gap-2">
              {[[postPreviewPath("x"), "X character counter"], [postPreviewPath("instagram"), "Instagram caption preview"], ["/free-tools/twitter-thread-maker", "Thread maker"]].map(([href, label]) => (
                <Link key={href} href={href} className="rounded-full border border-border px-3 py-1 text-[13px] hover:border-foreground/40">{label}</Link>
              ))}
              <Link href={FREE_TOOLS_PATH} className="rounded-full border border-border px-3 py-1 text-[13px] hover:border-foreground/40">All free tools</Link>
            </div>
          </div>
        </section>

        <section className="max-w-[760px]">
          <h2 className="mb-3 font-serif text-[24px] font-bold">FAQ</h2>
          <div className="flex flex-col divide-y divide-border">
            {T.faq.map((f) => (
              <details key={f.question} className="py-3">
                <summary className="cursor-pointer text-[15px] font-semibold">{f.question}</summary>
                <p className="mt-2 text-[14px] text-muted-foreground">{f.answer}</p>
              </details>
            ))}
          </div>
        </section>
      </div>
    </MarketingPageLayout>
  );
}
