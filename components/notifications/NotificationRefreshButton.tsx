import type { ComponentPropsWithoutRef } from "react";
import styles from "./NotificationRefreshButton.module.css";

export function NotificationRefreshButton({ className, ...props }: Omit<ComponentPropsWithoutRef<"button">, "children" | "type">) {
  return <button {...props} type="button" className={className ? `${styles.button} ${className}` : styles.button}>
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M20 11a8 8 0 1 0-2 6.3M20 5v6h-6" />
    </svg>
  </button>;
}
