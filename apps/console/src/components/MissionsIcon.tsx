/** Triple AgentRun chevron mark (`>>>`) used for the Missions navigation and page header. */
export function MissionsIcon({ size = 16, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 6l5 6-5 6" />
      <path d="M10 6l5 6-5 6" />
      <path d="M16 6l5 6-5 6" />
    </svg>
  );
}
