"use client";

import type { CSSProperties, ReactNode } from "react";
import { ui } from "@/lib/styles/ui";

type ChangeItem = {
    label?: string;
    before?: string;
    after: string;
    color?: string;
};

type InventoryLogCardLog = {
    id: number;
    action?: string | null;
    code?: string | null;
    created_at?: string | null;
    actor_name?: string | null;
    [key: string]: unknown;
};

type InventoryLogCardGroup = {
    latest: InventoryLogCardLog;
    logs: InventoryLogCardLog[];
};

type ReasonBadgeMeta = { text: string; style?: CSSProperties };

type Props = {
    group: InventoryLogCardGroup;
    isOpen: boolean;
    lang: string;
    noteText?: string;
    reasonBadgeText?: string;
    reasonBadgeStyle?: CSSProperties;
    showHeaderReasonBadge?: boolean;
    readOnlyText?: string;
    partLabel: string;
    itemName: string;
    categoryName: string;
    detailLabel: string;
    closeLabel: string;
    deleteLabel: string;
    isMaster?: boolean;
    onToggle?: () => void;
    onDeleteSingleLog?: (logId: number) => void;
    getActionBadge: (action: string) => string;
    getActionColor: (action: string) => string;
    formatDateTime: (value: string) => string;
    getLogChanges: (log: InventoryLogCardLog, lang: string) => ChangeItem[];
    getReasonBadge?: (log: InventoryLogCardLog) => ReasonBadgeMeta | null;
    historyFooter?: ReactNode;
    renderLogDetails?: (log: InventoryLogCardLog) => ReactNode;
};

export default function InventoryLogGroupCard({
    group,
    isOpen,
    lang,
    noteText = "-",
    reasonBadgeText = "",
    reasonBadgeStyle,
    showHeaderReasonBadge = true,
    readOnlyText = "",
    partLabel,
    itemName,
    categoryName,
    detailLabel,
    closeLabel,
    deleteLabel,
    isMaster = false,
    onToggle,
    onDeleteSingleLog,
    getActionBadge,
    getActionColor,
    formatDateTime,
    getLogChanges,
    getReasonBadge,
    renderLogDetails,
    historyFooter,
}: Props) {
    const log = group.latest;

    return (
        <div
            style={{
                ...ui.card,
                padding: "7px 10px",
                borderLeft: `4px solid ${getActionColor(log.action || "")}`,
                background: "#fff",
            }}
        >
            <div style={ui.cardRow}>
                <div style={{ flex: 1, minWidth: 0 }}>
                    <div
                        style={{
                            display: "flex",
                            alignItems: "center",
                            gap: 6,
                            flexWrap: "wrap",
                        }}
                    >
                        <span
                            style={{
                                ...ui.badgeMini,
                                background: getActionColor(log.action || ""),
                            }}
                        >
                            {getActionBadge(log.action || "")}
                        </span>

                        {showHeaderReasonBadge && reasonBadgeText && (
                            <span
                                style={{
                                    ...ui.badgeMini,
                                    minWidth: "auto",
                                    background: "#f3f4f6",
                                    color: "#374151",
                                    border: "1px solid #e5e7eb",
                                    ...reasonBadgeStyle,
                                }}
                            >
                                {reasonBadgeText}
                            </span>
                        )}

                        <span
                            style={{
                                fontSize: 14,
                                fontWeight: 700,
                                lineHeight: 1.2,
                                color: "#111827",
                            }}
                        >
                            {[log.code ? `[${log.code}]` : "", itemName]
                                .filter(Boolean)
                                .join(" ")}
                        </span>
                    </div>

                    <div
                        style={{
                            ...ui.metaText,
                            marginTop: 2,
                            wordBreak: "break-word",
                        }}
                    >
                        {[partLabel, categoryName, noteText && noteText !== "-" ? noteText : ""]
                            .filter(Boolean)
                            .join(" · ")}
                    </div>
                </div>

                <div
                    style={{
                        flexShrink: 0,
                        marginLeft: 10,
                        display: "flex",
                        alignItems: "center",
                    }}
                >
                    {onToggle && (
                        <button
                            type="button"
                            onClick={onToggle}
                            style={{
                                ...ui.subButton,
                                width: "auto",
                                minWidth: 72,
                                padding: "6px 10px",
                                fontWeight: 700,
                            }}
                        >
                            {isOpen ? closeLabel : detailLabel}
                        </button>
                    )}
                </div>
            </div>

            {isOpen && (
                <div
                    style={{
                        marginTop: 10,
                        paddingTop: 10,
                        borderTop: "1px solid #eee",
                        display: "flex",
                        flexDirection: "column",
                        gap: 8,
                    }}
                >
                    {group.logs.map((history) => {
                        const changes = getLogChanges(history, lang);

                        return (
                            <div
                                key={history.id}
                                style={{
                                    display: "grid",
                                    gridTemplateColumns: "minmax(0, 1fr) auto",
                                    gap: 10,
                                    padding: "8px 0",
                                    borderBottom: "1px solid #f3f4f6",
                                }}
                            >
                                <div
                                    style={{
                                        minWidth: 0,
                                        display: "flex",
                                        alignItems: "flex-start",
                                        gap: 6,
                                    }}
                                >
                                    {(() => {
                                        const meta = getReasonBadge?.(history) ?? null;
                                        if (!meta) return null;
                                        return (
                                            <span
                                                style={{
                                                    ...ui.badgeMini,
                                                    minWidth: "auto",
                                                    flexShrink: 0,
                                                    ...meta.style,
                                                }}
                                            >
                                                {meta.text}
                                            </span>
                                        );
                                    })()}
                                </div>

                                <div
                                    style={{
                                        textAlign: "right",
                                        flexShrink: 0,
                                        fontSize: 12,
                                        color: "#6b7280",
                                        whiteSpace: "nowrap",
                                        display: "flex",
                                        flexDirection: "column",
                                        alignItems: "flex-end",
                                        gap: 6,
                                    }}
                                >
                                    <div>
                                        {history.created_at
                                            ? formatDateTime(history.created_at)
                                            : "-"}
                                    </div>
                                    <div>{history.actor_name || "-"}</div>

                                    {readOnlyText && (
                                        <div
                                            style={{
                                                color: "#6b7280",
                                                fontSize: 11,
                                                fontWeight: 800,
                                            }}
                                        >
                                            {readOnlyText}
                                        </div>
                                    )}

                                    {isMaster && onDeleteSingleLog && !readOnlyText && (
                                        <button
                                            type="button"
                                            onClick={() => onDeleteSingleLog(history.id)}
                                            style={{
                                                ...ui.subButton,
                                                width: "auto",
                                                minWidth: 52,
                                                padding: "4px 8px",
                                                background: "crimson",
                                                color: "white",
                                                border: "1px solid crimson",
                                                fontSize: 12,
                                                fontWeight: 700,
                                            }}
                                        >
                                            {deleteLabel}
                                        </button>
                                    )}
                                </div>

                                <div
                                    style={{
                                        gridColumn: "1 / -1",
                                        minWidth: 0,
                                        display: "flex",
                                        flexDirection: "column",
                                        gap: 6,
                                    }}
                                >
                                    {changes.map((change, index) => (
                                        <div
                                            key={`${history.id}-${index}`}
                                            style={{
                                                display: "flex",
                                                alignItems: "center",
                                                gap: 8,
                                                minWidth: 0,
                                            }}
                                        >
                                            {change.label ? (
                                                <span
                                                    style={{
                                                        ...ui.badgeMini,
                                                        background: "#111827",
                                                        flexShrink: 0,
                                                    }}
                                                >
                                                    {change.label}
                                                </span>
                                            ) : null}

                                            <div
                                                style={{
                                                    fontSize: 13,
                                                    fontWeight: 700,
                                                    wordBreak: "break-word",
                                                    overflowWrap: "anywhere",
                                                    minWidth: 0,
                                                }}
                                            >
                                                {change.before ? (
                                                    <>
                                                        <span style={{ color: "#111827" }}>
                                                            {change.before}
                                                        </span>
                                                        <span style={{ color: "#9ca3af" }}>
                                                            {" "}
                                                            →{" "}
                                                        </span>
                                                        <span
                                                            style={{
                                                                color:
                                                                    change.color || "#111827",
                                                            }}
                                                        >
                                                            {change.after}
                                                        </span>
                                                    </>
                                                ) : (
                                                    <span
                                                        style={{
                                                            color:
                                                                change.color || "#111827",
                                                        }}
                                                    >
                                                        {change.after}
                                                    </span>
                                                )}
                                            </div>
                                        </div>
                                    ))}
                                    {renderLogDetails?.(history)}
                                </div>
                            </div>
                        );
                    })}
                    {historyFooter}
                </div>
            )}
        </div>
    );
}
