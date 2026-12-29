import { Listbox, ListboxButton, ListboxOption, ListboxOptions, Portal } from "@headlessui/react";
import { Check, ChevronDown } from "lucide-react";
import { type ButtonHTMLAttributes, forwardRef, useId } from "react";
import { cn } from "../lib/cn";
import { useFieldWiring } from "./field";
import { useScopedPortalRoot } from "./scoped-portal";

// A copy of the console's picker (apps/console/src/components/ui/picker.tsx), reduced to a field and a list of choices with what each
// says and whether it can be picked, so the workflow views import nothing of the console's and never draw a native select.

/** The picker's field, a button. Headless UI's ListboxButton writes its own aria-describedby over one given to it, so a
 *  Field's note and error come in as `describedBy`, which it passes through, and are put on here. */
const PickerButton = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & { describedBy?: string }>(({ describedBy, ...props }, ref) => (
  <button ref={ref} {...props} aria-describedby={props["aria-describedby"] ?? describedBy} />
));
PickerButton.displayName = "PickerButton";

/** One choice: its value and words. `description` explains it beneath its words in the open list, including why a
 *  disabled one cannot be picked. */
export type PickerOption = { value: string; label: string; description?: string; disabled?: boolean };

/** A field that opens its list right under itself (Headless UI's Listbox), with the keyboard and typeahead a listbox has.
 *  Square, the field's border, control-md rows and body text. `label` names it for assistive technology; inside a Field
 *  the Field's label, note and error are wired to it. `placeholder`: what the field reads while nothing is picked, in a
 *  placeholder's muted text. The field and each option carry their value (data-value). The open list renders in the
 *  views' portal root (useScopedPortalRoot), under the stylesheet's root class. */
export function Picker({ value, onChange, options, label, id, className, disabled = false, placeholder }: {
  value: string; onChange: (value: string) => void; options: PickerOption[]; label: string; id?: string; className?: string; disabled?: boolean; placeholder?: string;
}) {
  const picked = options.find((o) => o.value === value);
  const wiring = useFieldWiring();
  const descriptionId = useId();
  const portalRoot = useScopedPortalRoot();
  return (
    <Portal.Group target={portalRoot}>
      <Listbox value={value} onChange={onChange} disabled={disabled}>
        <ListboxButton as={PickerButton} id={id ?? wiring?.id} aria-label={label} describedBy={wiring?.describedBy} aria-invalid={wiring?.invalid || undefined} data-value={value}
          className={cn("flex h-control-md min-w-0 items-center justify-between gap-2 border border-input bg-background px-3 text-left font-mono text-body hover:border-foreground/60 focus-visible:outline-offset-0 disabled:opacity-60 data-[open]:border-foreground", className)}>
          <span className={cn("min-w-0 truncate", !picked?.value && "text-muted-foreground")}>{picked?.label ?? placeholder ?? ""}</span>
          <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        </ListboxButton>
        <ListboxOptions anchor="bottom start" data-picker-list=""
          className="z-popover max-h-72 w-[var(--button-width)] min-w-[12rem] overflow-auto border border-border-strong bg-background py-1 font-mono text-body shadow-float outline-none [--anchor-gap:2px] [--anchor-padding:8px]">
          {options.map((o, i) => (
            <ListboxOption key={o.value} value={o.value} disabled={o.disabled} data-value={o.value}
              aria-label={o.description ? o.label : undefined} aria-describedby={o.description ? `${descriptionId}-${i}` : undefined}
              className={cn("group flex min-h-10 cursor-pointer items-center gap-2 px-3 py-2 data-[disabled]:cursor-not-allowed data-[focus]:bg-accent data-[selected]:text-foreground",
                o.description ? "data-[disabled]:text-muted-foreground" : "data-[disabled]:opacity-50")}>
              <Check className={cn("invisible size-3.5 shrink-0 text-primary-text group-data-[selected]:visible", o.description && "mt-0.5 self-start")} aria-hidden />
              <span className={cn("min-w-0 break-words", !o.value && "text-muted-foreground")}>
                <span className="block">{o.label}</span>
                {o.description && <span id={`${descriptionId}-${i}`} className="mt-1 block font-sans text-small text-muted-foreground">{o.description}</span>}
              </span>
            </ListboxOption>
          ))}
        </ListboxOptions>
      </Listbox>
    </Portal.Group>
  );
}
