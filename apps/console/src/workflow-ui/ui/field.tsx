import * as React from "react";
import { cn } from "../lib/cn";

/** A field's text, in the design system's tokens: its edge, its type and its states. */
export const fieldClass = "w-full border border-input bg-background px-3 font-mono text-body placeholder:text-muted-foreground hover:border-foreground/60 focus-visible:outline-offset-0 read-only:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-45 aria-[invalid=true]:border-destructive";

/** The text of a field whose edge something else draws, which shows the focus for it. */
export const bareFieldClass = "min-w-0 bg-transparent font-mono text-body outline-none placeholder:text-muted-foreground focus-visible:outline-none disabled:cursor-not-allowed";

/** A text field of several lines. `bare`: only the text, inside a box that draws the edge. */
export const Textarea = React.forwardRef<HTMLTextAreaElement, React.TextareaHTMLAttributes<HTMLTextAreaElement> & { bare?: boolean }>(({ className, bare, ...props }, ref) => (
  <textarea ref={ref} {...props} className={cn(bare ? bareFieldClass : cn(fieldClass, "py-2.5"), className)} />
));
Textarea.displayName = "Textarea";
