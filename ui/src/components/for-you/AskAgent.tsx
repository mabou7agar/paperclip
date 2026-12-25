import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { SendHorizontal, X } from "lucide-react";
import type { Agent } from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { usePrimaryAgentPresentation } from "@/components/primary-agent/PrimaryAgentPresentation";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useStartAgentChat } from "@/hooks/useAgentChatNavigation";
import { askMessage, pickAskAgent, readAskAgent, saveAskAgent, type AskSubject } from "@/lib/for-you";
import { ForYouNote, ForYouSection } from "./ForYouSection";

/**
 * Ask any agent from the For you screen. It sends through the one agent chat
 * and opens that conversation, where the reply arrives.
 */
export function AskAgent({ companyId, userId, agents, subject, focusRequest, onClearSubject }: {
  companyId: string;
  userId: string | null;
  /** `undefined` while the list loads. */
  agents: readonly Agent[] | undefined;
  /** The waiting card this question is about. */
  subject: AskSubject | null;
  /** Changes each time "Ask about this" is tapped, so the field takes focus again. */
  focusRequest: number;
  onClearSubject: () => void;
}) {
  const fieldId = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const primaryAgentId = usePrimaryAgentPresentation(companyId)?.primaryAgentId;
  const [chosenId, setChosenId] = useState<string | null>(() => readAskAgent(companyId));
  const [question, setQuestion] = useState("");
  const startChat = useStartAgentChat(companyId, userId);
  const agent = pickAskAgent(agents ?? [], [chosenId, primaryAgentId]);
  const choices = (agents ?? []).filter((candidate) => candidate.status !== "terminated" && candidate.status !== "pending_approval");

  // The same message keeps its ID across retries, so it can never be sent twice.
  const attempt = useRef<{ key: string; id: string } | null>(null);
  const send = useMutation({
    mutationFn: async (input: { agent: Agent; body: string }) => {
      const key = `${input.agent.id}\n${input.body}`;
      if (attempt.current?.key !== key) attempt.current = { key, id: crypto.randomUUID() };
      await startChat({ ...input, clientRequestId: attempt.current.id });
    },
    onSuccess: () => {
      attempt.current = null;
      setQuestion("");
      onClearSubject();
    },
  });

  useEffect(() => {
    if (focusRequest === 0) return;
    field.current?.focus({ preventScroll: true });
    field.current?.scrollIntoView({ block: "center" });
  }, [focusRequest]);

  if (agents && !agent) {
    return <ForYouSection id="for-you-ask" title="Ask"><ForYouNote>There is no agent to ask yet.</ForYouNote></ForYouSection>;
  }

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!agent || !question.trim() || send.isPending) return;
    send.mutate({ agent, body: askMessage(question, subject) });
  };

  return (
    <ForYouSection id="for-you-ask" title="Ask">
      <Card className="gap-3 rounded-xl p-4">
        <form className="space-y-3" onSubmit={submit}>
          {subject && (
            <div className="flex items-center gap-2 rounded-md bg-muted py-1 pl-3 text-sm text-foreground" data-ask-subject>
              <span className="line-clamp-2 min-w-0 flex-1 wrap-anywhere">
                About {subject.identifier ? `${subject.identifier}: ` : ""}{subject.title}
              </span>
              <Button type="button" variant="ghost" size="icon" className="size-11 shrink-0" aria-label="Ask without this task" onClick={onClearSubject}>
                <X className="size-4" />
              </Button>
            </div>
          )}
          <label htmlFor={fieldId} className="sr-only">Your question</label>
          <Textarea
            ref={field}
            id={fieldId}
            value={question}
            onChange={(event) => setQuestion(event.target.value)}
            placeholder={agent ? `Ask ${agent.name} anything` : "Ask an agent"}
            enterKeyHint="enter"
          />
          {send.isError && (
            <p role="alert" className="text-sm text-destructive">Your question was not sent. {describeError(send.error).body}</p>
          )}
          <div className="flex items-center gap-2">
            <Select
              value={agent?.id ?? ""}
              onValueChange={(agentId) => {
                setChosenId(agentId);
                saveAskAgent(companyId, agentId);
              }}
              disabled={!agent}
            >
              <SelectTrigger aria-label="Agent to ask" className="min-w-0 flex-1 data-[size=default]:h-11 md:max-w-64 md:data-[size=default]:h-10">
                <SelectValue placeholder="Loading agents…" />
              </SelectTrigger>
              <SelectContent>
                {choices.map((candidate) => (
                  <SelectItem key={candidate.id} value={candidate.id} className="max-md:min-h-11">{candidate.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button type="submit" className="ml-auto h-11 md:h-10" disabled={!agent || !question.trim() || send.isPending}>
              <SendHorizontal className="size-4" />
              {send.isPending ? "Sending…" : "Send"}
            </Button>
          </div>
        </form>
      </Card>
    </ForYouSection>
  );
}
