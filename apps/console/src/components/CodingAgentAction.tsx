import { Textarea } from "@/components/ui/field";
import { ArrowUpRight, Check, ChevronDown, Code, Copy, MousePointer2, X } from "lucide-react";
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Button, buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { codingAgentLabels, codingAgentLink, codingAgents, CODING_AGENT_EVENT, readCodingAgent, rememberCodingAgent, type CodingAgent } from "@/lib/codingAgentLinks";
import codexIcon from "@/assets/coding-agents/codex.png";
import claudeIcon from "@/assets/coding-agents/claude-code.png";
import codexCliIcon from "@/assets/coding-agents/codex-cli.svg";
import claudeCliIcon from "@/assets/coding-agents/claude-code-cli.svg";

export function CodingAgentIcon({ agent }: { agent: CodingAgent | "" }) {
  const src = agent === "codex" ? codexIcon : agent === "claude" ? claudeIcon : agent === "codex-cli" ? codexCliIcon : agent === "claude-cli" ? claudeCliIcon : null;
  if (src) return <img src={src} width={18} height={18} alt="" aria-hidden className="size-[18px] shrink-0 object-contain" />;
  return agent === "cursor" ? <MousePointer2 className="size-4 shrink-0" aria-hidden /> : <Copy className="size-4 shrink-0" aria-hidden />;
}

function usePreferredAgent() {
  const [agent, setAgent] = useState<CodingAgent | "">(readCodingAgent);
  useEffect(() => {
    // The event carries the choice too: other buttons in this visit update even when storage is unavailable.
    const sync = (event: Event) => {
      const value: unknown = event instanceof CustomEvent ? event.detail : undefined;
      setAgent(codingAgents.includes(value as CodingAgent) ? value as CodingAgent : readCodingAgent());
    };
    window.addEventListener(CODING_AGENT_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => { window.removeEventListener(CODING_AGENT_EVENT, sync); window.removeEventListener("storage", sync); };
  }, []);
  const choose = (value: CodingAgent) => {
    rememberCodingAgent(value); setAgent(value);
    window.dispatchEvent(new CustomEvent(CODING_AGENT_EVENT, { detail: value }));
  };
  return { agent, choose };
}

/** `size`: the control's height, a Button's (`sm` by default, a toolbar's). Beside another button, give both the same. */
export type CodingAgentActionProps = { label: string; prompt: string; playgroundHref?: string; playgroundLabel?: string; disabled?: boolean; unavailable?: string; review?: boolean; compact?: boolean; compactIcon?: ReactNode; variant?: "outline" | "primary"; size?: "sm" | "md" | "lg" };

/** A remembered handoff destination. Selecting a destination only saves the preference; the main button opens or
 * copies the prompt. With `review`, the main button opens an editable draft for copying. */
export function CodingAgentAction({ label, prompt, playgroundHref, playgroundLabel = "API playground", disabled: off, unavailable, review = false, compact = false, compactIcon, variant = "outline", size = "sm" }: CodingAgentActionProps) {
  const { agent, choose } = usePreferredAgent();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [fallback, setFallback] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [position, setPosition] = useState<{ left: number; top: number; width: number; maxHeight: number } | null>(null);
  const primary = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const container = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const copyRequest = useRef(0);
  const id = useId();
  const disabled = off || !!unavailable;
  const reviewing = draft !== null;
  const href = review ? null : codingAgentLink(agent, prompt);
  const title = unavailable ?? (review ? "Review prompt" : agent ? href ? `Open in ${codingAgentLabels[agent]}` : `Copy prompt for ${codingAgentLabels[agent]}` : "Choose your coding agent");
  const close = () => { setOpen(false); trigger.current?.focus(); };
  const closePrompt = () => {
    copyRequest.current++;
    setDraft(null); setFallback(false); setCopied(false);
    (review ? primary : trigger).current?.focus();
  };
  const copy = async (value = prompt) => {
    const request = ++copyRequest.current;
    setOpen(false);
    try {
      await navigator.clipboard.writeText(value);
      if (request !== copyRequest.current) return;
      setCopied(true); setFallback(false);
    } catch {
      if (request !== copyRequest.current) return;
      setFallback(true);
      field.current?.focus(); field.current?.select();
    }
  };
  const openDraft = () => { setOpen(false); setDraft(prompt); };
  useEffect(() => {
    setCopied(false); setFallback(false);
    // Invalidate feedback after a context change or unmount, not the already requested clipboard write.
    return () => { copyRequest.current++; };
  }, [agent, prompt]);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  useEffect(() => {
    if (!open) { setPosition(null); return; }
    const place = () => {
      // The whole control is the anchor, not the chevron alone: the menu's left edge is the control's.
      const anchor = container.current!.getBoundingClientRect();
      const width = Math.min(240, window.innerWidth - 16);
      // Under the control from its left edge; from its right edge only where that would leave the viewport.
      const start = anchor.left + width <= window.innerWidth - 8 ? anchor.left : anchor.right - width;
      const height = Math.min(menu.current?.scrollHeight || 340, window.innerHeight - 16);
      const below = window.innerHeight - anchor.bottom - 12;
      const above = anchor.top - 12;
      const down = below >= height || below >= above;
      const maxHeight = Math.max(80, down ? below : above);
      setPosition({ width, left: Math.max(8, Math.min(start, window.innerWidth - width - 8)), top: down ? anchor.bottom + 4 : Math.max(8, anchor.top - Math.min(height, maxHeight) - 4), maxHeight });
    };
    place();
    const outside = (event: PointerEvent) => {
      if (!container.current?.contains(event.target as Node) && !menu.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => { document.removeEventListener("pointerdown", outside); window.removeEventListener("resize", place); window.removeEventListener("scroll", place, true); };
  }, [open]);
  // Keep the menu invisible until measured, then focus it after its position is committed. This avoids both a
  // first-frame jump and layout effects during static rendering (Storybook and the server-rendered test views).
  const positioned = position !== null;
  useEffect(() => {
    if (open && positioned) (menu.current?.querySelector<HTMLElement>('[aria-checked="true"]') ?? menu.current?.querySelector<HTMLElement>('[role="menuitemradio"]'))?.focus();
  }, [open, positioned]);
  useEffect(() => {
    if (fallback || reviewing) field.current?.focus();
    if (fallback) field.current?.select();
  }, [fallback, reviewing]);
  const navigate = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") { event.preventDefault(); close(); return; }
    if (event.key === "Tab") { close(); return; }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const items = [...menu.current!.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemradio"]')];
    const current = items.indexOf(document.activeElement as HTMLElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (current + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
  };
  const itemStyle = "flex w-full items-center gap-2 px-3 py-2 text-left text-body hover:bg-accent focus:bg-accent focus:outline-none";
  // The trailing arrow says the main action leaves the console for another app, as other such actions here do.
  const opensApp = !!href && !disabled && !compact && !copied;
  const content = <>{compact && compactIcon ? compactIcon : <CodingAgentIcon agent={agent} />}{compact ? <span className="sr-only">{copied ? "Copied" : label}</span> : copied ? "Copied" : label}{opensApp && <ArrowUpRight aria-hidden />}</>;
  const actionTitle = compact ? `${label} · ${title}` : title;
  // One edge and focus ring belong to the whole control; its two actions stay independently operable.
  const actionClass = `h-full !rounded-none border-0 bg-transparent text-inherit hover:bg-transparent focus-visible:bg-transparent focus-visible:outline-none ${compact ? "px-2" : size === "lg" ? "pl-5 pr-1.5" : size === "md" ? "pl-4 pr-1" : "pl-3 pr-1"}`;
  const activeTone = variant === "primary" ? "data-[state=open]:bg-primary/20 has-[:focus-visible]:bg-primary/20" : "data-[state=open]:bg-accent has-[:focus-visible]:bg-accent";
  return <div ref={container} role="group" aria-label={`${label} options`} data-state={open ? "open" : "closed"} data-size={size} className={cn(buttonVariants({ variant, size }), "shrink-0 items-stretch gap-0 overflow-hidden px-0 has-[:focus-visible]:outline has-[:focus-visible]:outline-focus has-[:focus-visible]:outline-offset-focus has-[:focus-visible]:outline-ring", activeTone)}>
    {href && !disabled
      ? <a href={href} title={actionTitle} aria-label={compact ? label : undefined} className={cn(buttonVariants({ variant: "ghost", size: "sm" }), actionClass)}>{content}</a>
      : <Button ref={primary} variant="ghost" size="sm" className={actionClass} disabled={disabled} title={actionTitle} aria-label={compact ? label : undefined} aria-haspopup={review ? "dialog" : undefined} onClick={() => review ? openDraft() : agent ? void copy() : setOpen(true)}>{content}</Button>}
    <Button ref={trigger} variant="ghost" size="icon" className={cn("h-full !rounded-none border-0 bg-transparent text-inherit hover:bg-transparent focus-visible:bg-transparent focus-visible:outline-none", size === "lg" ? "w-9" : size === "md" ? "w-8" : "w-7")} disabled={disabled} title={unavailable} aria-label={`Choose coding agent for ${label}`} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined}
      onClick={() => setOpen((v) => !v)} onKeyDown={(event) => { if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); setOpen(true); } }}><ChevronDown aria-hidden /></Button>
    <span className="sr-only" role="status">{copied && !reviewing ? "Prompt copied" : ""}</span>
    {open && createPortal(<div ref={menu} id={id} role="menu" aria-label="Coding agent" onKeyDown={navigate}
      className={`fixed z-popover overflow-y-auto border bg-card p-1 shadow-float${positioned ? "" : " invisible"}`} style={position ?? { width: 240 }}>
      {codingAgents.map((value) => <button key={value} type="button" role="menuitemradio" aria-checked={agent === value} tabIndex={-1} className={itemStyle} onClick={() => { choose(value); close(); }}>
        <CodingAgentIcon agent={value} />{codingAgentLabels[value]}{agent === value && <Check className="ml-auto size-3.5" aria-hidden />}
      </button>)}
      <div role="separator" className="my-1 border-t" />
      {playgroundHref && <a role="menuitem" tabIndex={-1} href={playgroundHref} className={itemStyle} onClick={() => setOpen(false)}><Code className="size-4" aria-hidden />{playgroundLabel}</a>}
      <button type="button" role="menuitem" tabIndex={-1} className={itemStyle} onClick={() => { if (review) openDraft(); else { trigger.current?.focus(); void copy(); } }}><Copy className="size-4" aria-hidden />{review ? "Review prompt" : "Copy prompt"}</button>
    </div>, document.body)}
    {(reviewing || fallback) && createPortal(<div className="fixed inset-0 z-popover grid place-items-center bg-overlay/70 p-4" onClick={(event) => { if (event.target === event.currentTarget) closePrompt(); }}>
      <div ref={dialog} role="dialog" aria-modal="true" aria-label={reviewing ? label : "Copy prompt"} className="w-full max-w-xl border bg-background p-5 shadow-float" onKeyDown={(event) => {
        if (event.key === "Escape") { event.preventDefault(); closePrompt(); }
        if (event.key === "Tab") {
          const items = [...dialog.current!.querySelectorAll<HTMLElement>("button, textarea")];
          if (event.shiftKey && document.activeElement === items[0]) { event.preventDefault(); items.at(-1)?.focus(); }
          else if (!event.shiftKey && document.activeElement === items.at(-1)) { event.preventDefault(); items[0]?.focus(); }
        }
      }}>
        <div className="mb-3 flex items-center justify-between gap-3"><p className="font-semibold">{reviewing ? label : "Copy prompt"}</p><Button size="icon" variant="ghost" aria-label="Close prompt" onClick={closePrompt}><X aria-hidden /></Button></div>
        {reviewing && <p className="mb-3 text-body text-muted-foreground">Review and edit this prompt, then paste it into {agent ? codingAgentLabels[agent] : "your coding agent"}.</p>}
        {fallback && <p className="mb-3 text-body text-muted-foreground" role="status">Clipboard access is unavailable. {reviewing ? "Copy the selected prompt with your keyboard." : "Copy this prompt into your coding agent."}</p>}
        <Textarea ref={field} readOnly={!reviewing} aria-label="Prompt to copy" value={draft ?? prompt} rows={9} className="w-full resize-y border bg-card p-3 font-mono text-small"
          onFocus={(event) => { if (!reviewing) event.currentTarget.select(); }}
          onChange={(event) => { copyRequest.current++; setDraft(event.target.value); setCopied(false); setFallback(false); }} />
        {reviewing && <div className="mt-3 flex items-center justify-end gap-3">
          {copied && <span role="status">Prompt copied</span>}
          <Button size="sm" onClick={() => void copy(draft)} disabled={!draft.trim()}><Copy aria-hidden /> Copy prompt</Button>
        </div>}
      </div>
    </div>, document.body)}
  </div>;
}
