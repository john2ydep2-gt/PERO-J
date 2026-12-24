import React, { useState } from "react";
import { Link } from "react-router-dom";
import type { DecodedEvent } from "../api";

interface Props {
  events: DecodedEvent[];
  emptyMessage?: string;
  emptySubtitle?: string;
}

export default function EventTable({
  events,
  emptyMessage = "No events found.",
  emptySubtitle = "Register your contract to start decoding events",
}: Props) {
  const [expandedSeq, setExpandedSeq] = useState<number | null>(null);
  const [sort, setSort] = useState<{ key: "seq" | "ledger" | "function"; dir: "asc" | "desc" } | null>(null);

  const sortedEvents = sort
    ? [...events].sort((a, b) => {
        const av = a[sort.key];
        const bv = b[sort.key];
        const cmp = typeof av === "number" && typeof bv === "number"
          ? av - bv
          : String(av).localeCompare(String(bv));
        return sort.dir === "asc" ? cmp : -cmp;
      })
    : events;

  const sortProps = (key: "seq" | "ledger" | "function") => ({
    "aria-sort": (sort?.key === key ? (sort.dir === "asc" ? "ascending" : "descending") : "none") as
      | "ascending" | "descending" | "none",
  });
  const sortButton = (key: "seq" | "ledger" | "function", label: string) => (
    <button
      type="button"
      onClick={() => setSort((s) => ({ key, dir: s?.key === key && s.dir === "asc" ? "desc" : "asc" }))}
      aria-label={`Sort by ${label}`}
      style={{ background: "none", border: 0, color: "inherit", cursor: "pointer", padding: 0, font: "inherit" }}
    >
      {label}
    </button>
  );
  if (!events.length) {
    return (
      <div style={{ textAlign: "center", padding: "40px 20px" }} role="status">
        <svg
          width="64"
          height="64"
          viewBox="0 0 24 24"
          fill="none"
          stroke="var(--muted)"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          style={{ marginBottom: 16 }}
          aria-hidden="true"
          focusable="false"
        >
          <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" />
          <path d="M3.27 6.96 12 12.01l8.73-5.05" />
          <path d="M12 22.08V12" />
        </svg>
        <p style={{ fontSize: 16, fontWeight: 500, color: "var(--text)", marginBottom: 8 }}>
          {emptyMessage}
        </p>
        <p style={{ fontSize: 14, color: "var(--muted)" }}>
          {emptySubtitle}
        </p>
      </div>
    );
  }

  return (
    <div
      role="region"
      aria-label="Decoded events, scrollable table"
      tabIndex={0}
      style={{ overflowX: "auto", WebkitOverflowScrolling: "touch", maxWidth: "100%" }}
    >
      <table style={{ width: "100%", minWidth: 560, borderCollapse: "collapse" }}>
        <caption className="sr-only">Decoded contract events</caption>
        <thead>
          <tr style={{ borderBottom: "1px solid var(--border)", color: "var(--muted)" }}>
            <th scope="col" style={th} {...sortProps("seq")}>{sortButton("seq", "Seq")}</th>
            <th scope="col" style={th} {...sortProps("ledger")}>{sortButton("ledger", "Ledger")}</th>
            <th scope="col" style={th} {...sortProps("function")}>{sortButton("function", "Function")}</th>
            <th scope="col" style={th}>Description</th>
          </tr>
        </thead>
        <tbody>
          {sortedEvents.map(ev => {
            const isExpanded = expandedSeq === ev.seq;
            const isLongDescription = ev.description.length > 60;
            return (
              <React.Fragment key={ev.seq}>
                <tr style={{ borderBottom: "1px solid var(--border)" }}>
                  <td style={td}>
                    <Link to={`/event/${ev.seq}`} aria-label={`View event ${ev.seq}`}>
                      #{ev.seq}
                    </Link>
                  </td>
                  <td style={td}>{ev.ledger.toLocaleString()}</td>
                  <td style={td}>
                    <span className="badge">{ev.function}</span>
                  </td>
                  <td 
                    style={{ 
                      ...td, 
                      maxWidth: isExpanded ? undefined : 480, 
                      overflow: isExpanded ? "visible" : "hidden",
                      textOverflow: isExpanded ? "clip" : "ellipsis",
                      whiteSpace: isExpanded ? "normal" : "nowrap",
                      wordBreak: isExpanded ? "break-word" : "normal",
                    }}
                    title={ev.description}
                  >
                    <span>{ev.description}</span>
                    {isLongDescription && (
                      <button
                        type="button"
                        aria-expanded={isExpanded}
                        aria-controls={`event-desc-${ev.seq}`}
                        aria-label={isExpanded ? "Collapse description" : "Expand description"}
                        onClick={(e) => {
                          e.stopPropagation();
                          setExpandedSeq(isExpanded ? null : ev.seq);
                        }}
                        style={{
                          marginLeft: 8,
                          padding: "2px 6px",
                          fontSize: 10,
                          cursor: "pointer",
                          background: "none",
                          border: "1px solid var(--border)",
                          borderRadius: 4,
                          color: "var(--muted)",
                          lineHeight: 1,
                        }}
                      >
                        <span aria-hidden="true">{isExpanded ? "▲" : "▼"}</span>
                      </button>
                    )}
                  </td>
                </tr>
                {isExpanded && isLongDescription && (
                  <tr
                    id={`event-desc-${ev.seq}`}
                    style={{ borderBottom: "1px solid var(--border)", backgroundColor: "var(--bg-secondary)" }}
                  >
                    <td colSpan={4} style={{ ...td, padding: 16 }}>
                      <div style={{ color: "var(--muted)", fontSize: 12, marginBottom: 8 }}>Full description:</div>
                      <div style={{ fontFamily: "monospace", fontSize: 12, wordBreak: "break-word", whiteSpace: "pre-wrap" }}>
                        {ev.description}
                      </div>
                    </td>
                  </tr>
                )}
              </React.Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

const th: React.CSSProperties = { textAlign: "left", padding: "8px 12px", fontWeight: 500, whiteSpace: "nowrap" };
const td: React.CSSProperties = { padding: "10px 12px" };
