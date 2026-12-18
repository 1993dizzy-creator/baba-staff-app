import type { ComponentPropsWithoutRef, CSSProperties } from "react";

export const notificationSwitchStyles = {
  switchButton: {
    display: "flex", alignItems: "center", gap: 6, flexShrink: 0, minHeight: 36, padding: "0 0 0 8px",
    borderWidth: "0 0 0 1px", borderStyle: "solid", borderColor: "#f1f2f4", background: "transparent", cursor: "pointer",
  },
  switchTrack: {
    position: "relative", display: "inline-block", flexShrink: 0, width: 40, height: 22, borderRadius: 999,
    background: "#d1d5db", transition: "background-color 0.18s ease",
  },
  switchTrackOn: { background: "#16a34a" },
  switchKnob: {
    position: "absolute", top: 2, left: 2, width: 18, height: 18, borderRadius: 999, background: "#fff",
    boxShadow: "0 1px 3px rgba(0,0,0,.3)", transition: "transform 0.18s ease",
  },
  switchKnobOn: { transform: "translateX(18px)" },
  switchDisabled: { cursor: "not-allowed", opacity: 0.5 },
  switchBusy: { opacity: 0.6 },
} satisfies Record<string, CSSProperties>;

type Props = Omit<ComponentPropsWithoutRef<"button">, "type" | "role" | "aria-checked" | "children"> & {
  on: boolean;
  "data-type"?: string;
};

export function NotificationSwitch({ on, disabled, style, ...props }: Props) {
  const s = notificationSwitchStyles;
  return <button {...props} type="button" role="switch" aria-checked={on} disabled={disabled}
    style={{ ...s.switchButton, ...(disabled && s.switchDisabled), ...style }}>
    <span aria-hidden="true" style={{ ...s.switchTrack, ...(on && s.switchTrackOn), ...(props["aria-busy"] && s.switchBusy) }}>
      <span style={{ ...s.switchKnob, ...(on && s.switchKnobOn) }} />
    </span>
  </button>;
}
