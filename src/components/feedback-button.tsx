"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Bug, Check, Lightbulb, Loader2, MessageSquarePlus, Send } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { getTool } from "@/lib/tools";
import { parseToolId } from "@/components/hash-router";

type FeedbackKind = "feedback" | "bug";

const KINDS: {
  id: FeedbackKind;
  label: string;
  icon: typeof Lightbulb;
  hint: string;
  selected: string;
}[] = [
  {
    id: "feedback",
    label: "Feedback",
    icon: Lightbulb,
    hint: "Ideas, wishes, things you love",
    selected: "border-primary bg-primary/10 text-primary",
  },
  {
    id: "bug",
    label: "Bug",
    icon: Bug,
    hint: "Something broken or sounding off",
    selected: "border-orange-600 bg-orange-600/10 text-orange-600 dark:text-orange-400",
  },
];

const MAX_LEN = 2000;

/** Human label for the hash route the report is sent from. */
function currentPageLabel(): { id: string; label: string } {
  const hash = typeof window !== "undefined" ? window.location.hash : "";
  const toolId = parseToolId(hash);
  if (toolId) {
    const tool = getTool(toolId);
    return { id: toolId, label: tool?.name ?? toolId };
  }
  const page = hash.replace(/^#\/?/, "").replace(/\/$/, "");
  if (!page) return { id: "", label: "Home" };
  if (page === "stats") return { id: "stats", label: "Stats" };
  return { id: page, label: page };
}

export function FeedbackButton() {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<FeedbackKind | null>(null);
  const [message, setMessage] = useState("");
  const [sending, setSending] = useState(false);
  // snapshot where the user was when they opened the dialog (route can't
  // change while the dialog is up, but the hash may include sub-params)
  const [page, setPage] = useState({ id: "", label: "Home" });

  const handleOpen = (next: boolean) => {
    if (next) setPage(currentPageLabel());
    setOpen(next);
  };

  const remaining = MAX_LEN - message.length;
  const canSubmit = kind !== null && message.trim().length >= 3 && !sending;

  const submit = async () => {
    if (!canSubmit || !kind) return;
    setSending(true);
    try {
      const res = await fetch("/api/feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind,
          message: message.trim(),
          page: page.label,
        }),
      });
      const data = (await res.json().catch(() => null)) as
        | { ok: boolean; error?: string }
        | null;
      if (res.ok && data?.ok) {
        toast.success(
          kind === "bug"
            ? "Bug report sent — thanks for the help!"
            : "Feedback sent — thanks for the love!"
        );
        setOpen(false);
        setKind(null);
        setMessage("");
      } else {
        toast.error(data?.error ?? "Couldn't send your report — try again.");
      }
    } catch {
      toast.error("Network hiccup — couldn't send your report.");
    } finally {
      setSending(false);
    }
  };

  return (
    <>
      <Dialog open={open} onOpenChange={handleOpen}>
        <Button
          size="sm"
          variant="outline"
          className={cn(
            "gap-1.5 border-primary/50 bg-primary/5 font-semibold text-primary",
            "hover:border-primary hover:bg-primary/15 hover:text-primary"
          )}
          onClick={() => handleOpen(true)}
          aria-label="Send feedback or report a bug"
        >
          <MessageSquarePlus className="size-4" />
          <span className="hidden sm:inline">Feedback</span>
        </Button>

        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <MessageSquarePlus className="size-5 text-primary" />
              Feedback &amp; bug reports
            </DialogTitle>
            <DialogDescription>
              Spotted something broken, or got an idea? Pick a tag and
              drop it below — it lands straight on my desk.
            </DialogDescription>
          </DialogHeader>

          <div className="grid grid-cols-2 gap-3">
            {KINDS.map((k) => {
              const Icon = k.icon;
              const active = kind === k.id;
              return (
                <button
                  key={k.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setKind(k.id)}
                  className={cn(
                    "flex flex-col items-start gap-1.5 rounded-xl border p-4 text-left transition-all",
                    "hover:border-foreground/25 active:scale-[0.98]",
                    active
                      ? k.selected
                      : "border-border text-foreground/80"
                  )}
                >
                  <span className="flex items-center gap-2 font-semibold">
                    <Icon className="size-4.5" />
                    {k.label}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {k.hint}
                  </span>
                  {active ? (
                    <span
                      className={cn(
                        "flex size-5 items-center justify-center rounded-full text-white",
                        k.id === "bug" ? "bg-orange-600" : "bg-primary"
                      )}
                    >
                      <Check className="size-3" />
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>

          <div className="flex flex-col gap-2">
            <Textarea
              value={message}
              onChange={(e) => setMessage(e.target.value.slice(0, MAX_LEN))}
              placeholder={
                kind === "bug"
                  ? "What happened? What tool were you on? What did you hear/see?"
                  : kind === "feedback"
                    ? "What would make SubForge better for you?"
                    : "Write your report…"
              }
              rows={5}
              aria-label="Your report"
              disabled={kind === null}
              className={cn(
                "resize-none transition-opacity",
                kind === null && "opacity-50"
              )}
            />
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>
                From: <strong className="font-medium">{page.label}</strong>
              </span>
              <span
                className={cn(
                  "tabular-nums",
                  remaining < 100 && "text-orange-600 dark:text-orange-400"
                )}
              >
                {remaining} left
              </span>
            </div>
          </div>

          <DialogFooter>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setOpen(false)}
              disabled={sending}
            >
              Cancel
            </Button>
            <Button size="sm" onClick={submit} disabled={!canSubmit}>
              {sending ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  Sending…
                </>
              ) : (
                <>
                  <Send className="size-4" />
                  Send report
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
