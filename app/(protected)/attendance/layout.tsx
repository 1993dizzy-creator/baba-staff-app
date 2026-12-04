import AttendanceSessionGuard from "@/components/AttendanceSessionGuard";
import { LeavePendingBanner } from "@/components/attendance/LeavePendingBanner";

export default function AttendanceLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return <AttendanceSessionGuard><LeavePendingBanner />{children}</AttendanceSessionGuard>;
}
