import { BadgeDollarSign, Brain, CalendarClock, Code, Factory, FolderKanban, History, LayoutGrid, LayoutTemplate, LogOut, Menu, Monitor, Moon, Settings, Sparkles, Sun, Workflow } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { ConnectionBanner } from "@/components/Connection";
import { DojoIcon } from "@/components/DojoIcon";
import { MissionsIcon } from "@/components/MissionsIcon";
import { Wordmark } from "@/components/Wordmark";
import { Button, NavItem } from "@/components/ui";
import { cn } from "@/lib/utils";
import { applyTheme, currentTheme, saveTheme, type Theme, THEMES } from "@/lib/theme";

export type Section = "mission" | "missions" | "projects" | "factory" | "playground" | "agents" | "workflows" | "runs" | "dojo" | "templates" | "suggestions" | "triggers" | "wrapped" | "settings" | "free";

/** Each section as the browser's tab names it. */
const PLACES: Record<Section, string> = { mission: "Mission Control", missions: "Missions", projects: "Projects", factory: "Agent Factory", playground: "Playground", agents: "Agents", workflows: "Workflows", runs: "Runs", dojo: "Dojo", templates: "Templates", suggestions: "Suggested agents", triggers: "Triggers", wrapped: "Wrapped", settings: "Settings", free: "Free" };
const ROUTES: Record<Section, string> = { mission: "#/", missions: "#/missions", projects: "#/projects", factory: "#/factory", playground: "#/playground", agents: "#/agents", workflows: "#/workflows", runs: "#/runs", dojo: "#/dojo", templates: "#/templates", suggestions: "#/suggestions", triggers: "#/triggers", wrapped: "#/wrapped", settings: "#/settings/keys", free: "#/free" };
const THEME_LABEL: Record<Theme, [string, typeof Brain]> = { system: ["System", Monitor], light: ["Light", Sun], dark: ["Dark", Moon] };

/** System (the OS's), Light or Dark: a pick shows at once and is kept in this browser (lib/theme). */
function ThemeSwitch() {
  // The pick in force: kept in this browser, or held on this page when the storage refused it.
  const [theme, setTheme] = useState<Theme>(() => currentTheme());
  const pick = (t: Theme) => { saveTheme(t); applyTheme(t); setTheme(t); };
  return (
    <div role="group" aria-label="Theme" className="flex gap-1 border p-1">
      {THEMES.map((t) => {
        const [label, Icon] = THEME_LABEL[t];
        return (
          <Button key={t} variant="ghost" size="sm" aria-label={label} title={label} aria-pressed={theme === t} onClick={() => pick(t)}
            className={cn("flex flex-1 items-center justify-center py-1.5 text-muted-foreground hover:bg-accent hover:text-foreground", theme === t && "bg-accent text-foreground")}>
            <Icon className="size-4" aria-hidden />
          </Button>
        );
      })}
    </div>
  );
}

export type ShellProps = { active: Section; settings?: boolean; triggers?: boolean; banners?: ReactNode; onNavigate?: (s: Section) => void; onSignOut?: () => void; onSignOutEverywhere?: () => void; children: ReactNode };

/** The hosted console's workspace shell, with only destinations this server supports. The logo row aligns with
 * the 48px page toolbar. Agents, Templates and Runs are direct destinations in the sidebar. */
export function Shell({ active, settings = false, triggers = false, banners, onNavigate, onSignOut, onSignOutEverywhere, children }: ShellProps) {
  const [open, setOpen] = useState(false);
  const [everywhere, setEverywhere] = useState(false);
  // The keyboard's place: the confirm opens on Cancel, and Cancel or Escape gives the focus back to its trigger.
  const trigger = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const reopened = useRef(false);
  useEffect(() => {
    if (everywhere) cancel.current?.focus();
    else if (reopened.current) trigger.current?.focus();
  }, [everywhere]);
  const closeEverywhere = () => { reopened.current = true; setEverywhere(false); };
  const navigate = (section: Section) => { if (onNavigate) onNavigate(section); else location.hash = ROUTES[section]; setOpen(false); };
  // The browser's tab names the place: "Runs · AgentRun".
  const place = PLACES[active];
  useEffect(() => { document.title = place ? `${place} · AgentRun` : "AgentRun"; }, [place]);
  const main = useRef<HTMLElement>(null);
  return (
    <div className="relative flex h-dvh min-h-0 flex-col overflow-hidden bg-background text-foreground roomy:flex-row">
      <Button type="button" size="sm" onClick={() => main.current?.focus()} className="sr-only focus-visible:not-sr-only focus-visible:absolute focus-visible:left-2 focus-visible:top-2 focus-visible:z-toast focus-visible:inline-flex focus-visible:bg-card focus-visible:px-3">Skip to the page</Button>
      <header className="flex h-12 shrink-0 items-center justify-between border-b px-4 roomy:hidden">
        <button type="button" onClick={() => navigate("mission")} aria-label="AgentRun home"><Wordmark /></button>
        <Button size="icon" aria-label="Navigation" aria-expanded={open} onClick={() => setOpen((v) => !v)}><Menu className="size-4" aria-hidden /></Button>
      </header>
      <aside className={cn("shrink-0 flex-col border-r bg-background roomy:flex roomy:h-dvh roomy:overflow-y-auto roomy:w-sidebar", open ? "flex max-h-[60dvh] overflow-y-auto border-b roomy:max-h-none" : "hidden")}>
        <div className="hidden h-12 shrink-0 items-center border-b px-4 roomy:flex">
          <button type="button" onClick={() => navigate("mission")} aria-label="AgentRun home"><Wordmark /></button>
        </div>
        <nav aria-label="Navigation" className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 pt-3">
          <div className="space-y-0.5">
            <NavItem className="w-full" active={active === "mission"} onClick={() => navigate("mission")}><LayoutGrid className="size-4 shrink-0" aria-hidden />Mission Control</NavItem>
            <NavItem className="w-full" active={active === "missions"} onClick={() => navigate("missions")}><MissionsIcon size={16} className="shrink-0" />Missions</NavItem>
            <NavItem className="w-full" active={active === "projects"} onClick={() => navigate("projects")}><FolderKanban className="size-4 shrink-0" aria-hidden />Projects</NavItem>
            <NavItem className="w-full" active={active === "factory"} onClick={() => navigate("factory")}><Factory className="size-4 shrink-0" aria-hidden />Agent Factory</NavItem>
            <NavItem className="w-full" active={active === "playground"} onClick={() => navigate("playground")}><Code className="size-4 shrink-0" aria-hidden />API playground</NavItem>
            <NavItem className="w-full" active={active === "free"} onClick={() => navigate("free")}><BadgeDollarSign className="size-4 shrink-0" aria-hidden />Free</NavItem>
            <NavItem className="w-full" active={active === "agents"} onClick={() => navigate("agents")}><Brain className="size-4 shrink-0" aria-hidden />Agents</NavItem>
            <NavItem className="w-full" active={active === "workflows"} onClick={() => navigate("workflows")}><Workflow className="size-4 shrink-0" aria-hidden />Workflows</NavItem>
            <NavItem className="w-full" active={active === "suggestions"} onClick={() => navigate("suggestions")}><Sparkles className="size-4 shrink-0" aria-hidden />Suggested</NavItem>
            <NavItem className="w-full" active={active === "templates"} onClick={() => navigate("templates")}><LayoutTemplate className="size-4 shrink-0" aria-hidden />Templates</NavItem>
            <NavItem className="w-full" active={active === "runs"} onClick={() => navigate("runs")}><History className="size-4 shrink-0" aria-hidden />Runs</NavItem>
            {triggers && <NavItem className="w-full" active={active === "triggers"} onClick={() => navigate("triggers")}><CalendarClock className="size-4 shrink-0" aria-hidden />Triggers</NavItem>}
            <NavItem className="w-full" active={active === "dojo"} onClick={() => navigate("dojo")}><DojoIcon size={16} className="shrink-0" />Learning Dojo</NavItem>
          </div>
          {settings && <div data-sidebar-account className="mt-auto border-t pb-2 pt-3">
            <NavItem className="w-full" active={active === "settings"} onClick={() => navigate("settings")}><Settings className="size-4 shrink-0" aria-hidden />Settings</NavItem>
          </div>}
        </nav>
        <div className="shrink-0 space-y-2 px-3 pb-4 pt-3">
          <ThemeSwitch />
          <Button onClick={onSignOut} className="w-full justify-start"><LogOut aria-hidden />Sign out</Button>
        {onSignOutEverywhere && (everywhere ? (
          <div role="alertdialog" aria-label="Sign out everywhere?" onKeyDown={(e) => { if (e.key === "Escape") closeEverywhere(); }} className="mt-2 space-y-2 border border-destructive/50 px-3 py-2.5 text-small">
            <p>Signs out every browser and phone signed in to this server, this one too.</p>
            <div className="flex flex-wrap gap-2">
              <Button size="xs" variant="destructive" onClick={() => { setEverywhere(false); onSignOutEverywhere(); }}>Sign out everywhere</Button>
              <Button size="xs" ref={cancel} onClick={closeEverywhere}>Cancel</Button>
            </div>
          </div>
        ) : (
          <Button size="sm" variant="ghost" ref={trigger} onClick={() => setEverywhere(true)} className="mt-1 w-full justify-start text-muted-foreground hover:text-foreground">Sign out everywhere</Button>
        ))}
        </div>
      </aside>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <ConnectionBanner />
        {banners}
        <main ref={main} tabIndex={-1} className="relative min-h-0 min-w-0 flex-1 overflow-auto outline-none">{children}</main>
      </div>
    </div>
  );
}
