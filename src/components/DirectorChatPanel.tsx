"use client";

import React, { useEffect, useRef, useState } from "react";
import { Bot, CheckCircle2, Loader2, MapPin, Send, Sparkles, User, X } from "lucide-react";
import type { FramePin, MemoryState, VideoProject } from "@/types/studio";

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  videoUpdated?: boolean;
  pinLabels?: string[];
}

interface DirectorChatPanelProps {
  project: VideoProject | null;
  pins: FramePin[];
  onRemovePin: (pinId: string) => void;
  onClearPins: () => void;
  onProjectUpdated: (
    updated: VideoProject,
    memory?: MemoryState,
    focusTimestampSec?: number
  ) => void;
}

const QUICK_PROMPTS = [
  "Animation too slow — make motion punchier",
  "Use Reference #1 prominently here",
  "Voiceover feels rushed — shorten text",
  "Make headline bigger & transition dramatic",
  "Switch captions to Neon Cyber",
];

export default function DirectorChatPanel({
  project,
  pins,
  onRemovePin,
  onClearPins,
  onProjectUpdated,
}: DirectorChatPanelProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const [input, setInput] = useState("");
  const [isSending, setIsSending] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: "welcome",
      role: "assistant",
      text: "Hi! I'm your AI Video Director. Pause the video and click anywhere on the frame to drop one or more pins (#1, #2, #3...), then tell me what to fix — or ask me anything like normal Gemini. Every fix is remembered so the mistake never repeats!",
    },
  ]);

  useEffect(() => {
    scrollRef.current?.scrollTo({
      top: scrollRef.current.scrollHeight,
      behavior: "smooth",
    });
  }, [messages]);

  // Auto-focus chat input when a new frame pin is dropped
  useEffect(() => {
    if (pins.length > 0) {
      inputRef.current?.focus();
    }
  }, [pins.length]);

  const sendMessage = async (textOverride?: string) => {
    const content = (textOverride ?? input).trim();
    if ((!content && pins.length === 0) || isSending) return;

    const pinLabels = pins.map(
      (p) => `Pin #${p.number} (${p.timestampSec.toFixed(1)}s • S${p.sceneIndex + 1} @ ${p.x}%,${p.y}%)`
    );

    const userMsg: ChatMessage = {
      id: `u-${Date.now()}`,
      role: "user",
      text: content || `Fix ${pins.length} pinned frame(s)`,
      pinLabels: pinLabels.length > 0 ? pinLabels : undefined,
    };

    const nextHistory = [...messages, userMsg];
    setMessages(nextHistory);
    if (!textOverride) setInput("");
    setIsSending(true);

    try {
      const res = await fetch("/api/director-chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: content,
          projectId: project?.id,
          pins,
          history: nextHistory.slice(-8).map((m) => ({ role: m.role, text: m.text })),
        }),
      });

      const raw = await res.text();
      let data: {
        reply?: string;
        videoUpdated?: boolean;
        focusTimestampSec?: number;
        project?: VideoProject;
        memory?: MemoryState;
        error?: string;
      };
      try {
        data = JSON.parse(raw);
      } catch {
        data = { error: `Unexpected server response (${res.status})` };
      }

      if (data.videoUpdated && data.project) {
        onProjectUpdated(data.project, data.memory, data.focusTimestampSec);
        onClearPins();
      }

      setMessages((prev) => [
        ...prev,
        {
          id: `a-${Date.now()}`,
          role: "assistant",
          text: data.reply || data.error || "Done!",
          videoUpdated: Boolean(data.videoUpdated),
        },
      ]);
    } catch (err) {
      setMessages((prev) => [
        ...prev,
        {
          id: `a-${Date.now()}`,
          role: "assistant",
          text: err instanceof Error ? err.message : "Could not reach AI Director.",
        },
      ]);
    } finally {
      setIsSending(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    sendMessage();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  };

  return (
    <div className="flex h-[820px] flex-col rounded-2xl border border-white/10 bg-panel/90 shadow-2xl">
      {/* Clean Chat Header */}
      <div className="flex items-center justify-between border-b border-white/10 px-4 py-3">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-gradient-to-br from-accent to-neon text-slate-950">
            <Sparkles className="h-4 w-4" />
          </div>
          <div>
            <h2 className="text-sm font-bold text-white">AI Director Chat</h2>
            <p className="text-[11px] text-slate-400">
              {project ? `Active video: ${project.title}` : "Ask Gemini or drop frame pins to edit"}
            </p>
          </div>
        </div>
      </div>

      {/* Message Stream */}
      <div ref={scrollRef} className="flex-1 space-y-3 overflow-y-auto p-4">
        {messages.map((msg) => (
          <div
            key={msg.id}
            className={`flex gap-2.5 ${msg.role === "user" ? "justify-end" : "justify-start"}`}
          >
            {msg.role === "assistant" && (
              <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-accent/20 text-neon">
                <Bot className="h-4 w-4" />
              </div>
            )}

            <div
              className={`max-w-[85%] rounded-2xl px-3.5 py-2.5 text-xs leading-relaxed ${
                msg.role === "user"
                  ? "bg-accent text-white"
                  : "border border-white/10 bg-obsidian/90 text-slate-200"
              }`}
            >
              {msg.pinLabels && msg.pinLabels.length > 0 && (
                <div className="mb-1.5 flex flex-wrap gap-1">
                  {msg.pinLabels.map((lbl) => (
                    <span
                      key={lbl}
                      className="inline-flex items-center gap-1 rounded-full bg-amber-400/20 px-2 py-0.5 text-[10px] font-semibold text-amber-200"
                    >
                      <MapPin className="h-2.5 w-2.5" />
                      {lbl}
                    </span>
                  ))}
                </div>
              )}
              <div className="whitespace-pre-wrap">{msg.text}</div>
              {msg.videoUpdated && (
                <div className="mt-2 inline-flex items-center gap-1 rounded-full bg-emerald-500/20 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                  <CheckCircle2 className="h-3 w-3" />
                  Video fixed &amp; saved to memory
                </div>
              )}
            </div>

            {msg.role === "user" && (
              <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-white/10 text-slate-200">
                <User className="h-4 w-4" />
              </div>
            )}
          </div>
        ))}

        {isSending && (
          <div className="flex items-center gap-2 text-xs text-slate-400">
            <Loader2 className="h-3.5 w-3.5 animate-spin text-neon" />
            Applying fixes &amp; learning...
          </div>
        )}
      </div>

      {/* Multi-Pin Tray + Quick Chips + Input Box */}
      <div className="space-y-2.5 border-t border-white/10 p-3">
        {pins.length > 0 && (
          <div className="space-y-1.5 rounded-xl border border-amber-400/35 bg-amber-500/10 p-2.5">
            <div className="flex items-center justify-between text-[11px]">
              <span className="font-bold text-amber-300">
                Attached Frame Pins ({pins.length})
              </span>
              <button
                type="button"
                onClick={onClearPins}
                className="text-[10px] text-slate-300 hover:text-white"
              >
                Clear all
              </button>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {pins.map((pin) => (
                <span
                  key={pin.id}
                  className="inline-flex items-center gap-1.5 rounded-full bg-amber-400 px-2.5 py-0.5 text-[11px] font-bold text-slate-950"
                >
                  <MapPin className="h-3 w-3" />
                  #{pin.number} • {pin.timestampSec}s (S{pin.sceneIndex + 1} {pin.x}%,{pin.y}%)
                  <button
                    type="button"
                    onClick={() => onRemovePin(pin.id)}
                    className="rounded-full hover:bg-black/15"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              ))}
            </div>
          </div>
        )}

        <div className="flex flex-wrap gap-1.5">
          {QUICK_PROMPTS.map((q) => (
            <button
              key={q}
              type="button"
              disabled={isSending}
              onClick={() => (pins.length > 0 ? sendMessage(q) : setInput(q))}
              className="rounded-full border border-white/10 bg-white/5 px-2.5 py-1 text-[11px] text-slate-300 transition hover:border-amber-400/50 hover:text-white disabled:opacity-50"
            >
              + {q}
            </button>
          ))}
        </div>

        <form onSubmit={handleSubmit} className="space-y-2">
          <textarea
            ref={inputRef}
            rows={3}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={
              pins.length > 0
                ? `Describe what to fix for ${pins.length} pinned spot(s)... (Enter to send, Shift+Enter for new line)`
                : project
                  ? "Ask Gemini or describe changes for this video... (Enter to send, Shift+Enter for new line)"
                  : "Ask for video ideas, hooks, or scripts..."
            }
            className="min-h-[92px] w-full resize-y rounded-xl border border-white/15 bg-obsidian p-3 text-sm leading-relaxed text-white placeholder-slate-500 focus:border-neon focus:outline-none"
          />
          <div className="flex items-center justify-between">
            <span className="text-[11px] text-slate-500">
              Enter to send • Shift+Enter for new line
            </span>
            <button
              type="submit"
              disabled={isSending || (!input.trim() && pins.length === 0)}
              className="flex items-center gap-1.5 rounded-xl bg-gradient-to-r from-accent to-neon px-5 py-2.5 text-xs font-bold text-slate-950 shadow-lg shadow-accent/20 transition hover:opacity-95 disabled:opacity-50"
            >
              <Send className="h-3.5 w-3.5" />
              {pins.length > 0 ? "Fix & Learn" : "Send"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
