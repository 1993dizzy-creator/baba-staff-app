import Image from "next/image";
import type { Reservation } from "@/lib/reservations/types";
import styles from "./reservations.module.css";

const sources = { zalo: { icon: "/icons/zalo.svg", label: "Zalo" } } satisfies
  Record<NonNullable<Reservation["source"]>, { icon: string; label: string }>;

export default function ReservationSourceIcon({ source }: { source: Reservation["source"] }) {
  const display = source && sources[source];
  return display ? <Image className={styles.sourceIcon} src={display.icon} alt={display.label} width={18} height={18} unoptimized /> : null;
}
