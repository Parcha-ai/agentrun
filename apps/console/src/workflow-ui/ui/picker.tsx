import { Listbox, ListboxButton, ListboxOption, ListboxOptions } from "@headlessui/react";
import { Check, ChevronDown } from "lucide-react";
import { type ButtonHTMLAttributes, forwardRef } from "react";
import { cn } from "../lib/cn";
import { useFieldWiring } from "./field";

// A copy of the console's picker (components/ui/picker.tsx), reduced to a field and a list of words, so the workflow
// views import nothing of the console's and never draw a native select.

/** The picker's field, a button. Headless UI's ListboxButton writes its own aria-describedby over one given to it, so a
 *  Field's note and error come in as `describedBy`, which it passes through, and are put on here. */
const PickerButton = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & { describedBy?: string }>(({ describedBy, ...props }, ref) => (
  <button ref={ref} {...props} aria-describedby={props["aria-describedby"] ?? describedBy} />
));
PickerButton.displayName = "PickerButton";

/** One choice: its value and words. */
export type PickerOption = { value: string; label: string };

/** A field that opens its list right under itself (Headless UI's Listbox), with the keyboard and typeahead a listbox has.
 *  Square, the field's border, control-md rows and body text. `label` names it for assistive technology; inside a Field
 *  the Field's label, note and error are wired to it. `placeholder`: what the field reads while nothing is picked, in a
 *  placeholder's muted text. The field and each option carry their value (data-value). */
export function Picker({ value, onChange, options, label, id, className, disabled = false, placeholder }: {
  value: string; onChange: (value: string) => void; options: PickerOption[]; label: string; id?: string; className?: string; disabled?: boolean; placeholder?: string;
}) {
  const picked = options.find((o) => o.value === value);
  const wiring = useFieldWiring();
  return (
    <Listbox value={value} onChange={onChange} disabled={disabled}>
      <ListboxButton as={PickerButton} id={id ?? wiring?.id} aria-label={label} describedBy={wiring?.describedBy} aria-invalid={wiring?.invalid || undefined} data-value={value}
        className={cn("flex h-control-md min-w-0 items-center justify-between gap-2 border border-input bg-background px-3 text-left font-mono text-body hover:border-foreground/60 focus-visible:outline-offset-0 disabled:opacity-60 data-[open]:border-foreground", className)}>
        <span className={cn("min-w-0 truncate", !picked?.value && "text-muted-foreground")}>{picked?.label ?? placeholder ?? ""}</span>
        <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      </ListboxButton>
      <ListboxOptions anchor="bottom start" data-picker-list=""
        className="z-popover max-h-72 w-[var(--button-width)] min-w-[12rem] overflow-auto border border-border-strong bg-background py-1 font-mono text-body shadow-float outline-none [--anchor-gap:2px] [--anchor-padding:8px]">
        {options.map((o) => (
          <ListboxOption key={o.value} value={o.value} data-value={o.value}
            className="group flex min-h-10 cursor-pointer items-center gap-2 px-3 py-2 data-[focus]:bg-accent data-[selected]:text-foreground">
            <Check className="invisible size-3.5 shrink-0 text-primary-text group-data-[selected]:visible" aria-hidden />
            <span className={cn("min-w-0 break-words", !o.value && "text-muted-foreground")}>{o.label}</span>
          </ListboxOption>
        ))}
      </ListboxOptions>
    </Listbox>
  );
}
