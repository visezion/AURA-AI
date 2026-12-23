import { useState, type FormEvent } from "react";
import { errorMessage } from "../../api/client";
import { useSubmitKey } from "../../api/useSubmitKey";
import { Dialog } from "../../components/Dialog";
import { useToast } from "../../components/Toast";
import { Button, Notice, SelectField, TextArea } from "../../components/ui";
import { FEEDBACK_TYPES, useSubmitFeedback, type FeedbackSeverity, type FeedbackType } from "./feedbackApi";

/** Send feedback or report an issue about the page the user is on (organization-owned record). */
export function FeedbackDialog({ open, tenantId, onClose }: { open: boolean; tenantId: string; onClose: () => void }) {
  const toast = useToast();
  const key = useSubmitKey();
  const send = useSubmitFeedback(tenantId);
  const [type, setType] = useState<FeedbackType>("feedback");
  const [severity, setSeverity] = useState<FeedbackSeverity | "">("");
  const [message, setMessage] = useState("");
  const [includePage, setIncludePage] = useState(true);
  const [problem, setProblem] = useState<string | null>(null);

  const close = () => { send.reset(); onClose(); };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!message.trim()) return setProblem("Write a few words about what happened or what you would like.");
    setProblem(null);
    const body = {
      type,
      message: message.trim(),
      page_url: includePage ? `${window.location.pathname}${window.location.search}`.slice(0, 500) : null,
      severity: type === "bug" && severity ? severity : null,
    };
    send.mutate({ body, key: key.get(body) }, {
      onSuccess: () => {
        key.reset();
        toast.success("Thank you. Your feedback was sent to your organization's admins.");
        setMessage(""); setType("feedback"); setSeverity("");
        onClose();
      },
    });
  };

  return (
    <Dialog open={open} title="Send feedback" onClose={close} footer={<><Button onClick={close}>Cancel</Button><Button variant="primary" type="submit" form="feedback-form" busy={send.isPending}>Send</Button></>}>
      <form id="feedback-form" className="form" onSubmit={submit} noValidate>
        <SelectField label="What is this about?" value={type} onChange={(e) => setType(e.target.value as FeedbackType)}>
          {FEEDBACK_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
        </SelectField>
        {type === "bug" && (
          <SelectField label="How serious is it? (optional)" value={severity} onChange={(e) => setSeverity(e.target.value as FeedbackSeverity | "")}>
            <option value="">Not sure</option><option value="low">Low: a small annoyance</option><option value="medium">Medium: it gets in the way</option><option value="high">High: I cannot finish my work</option><option value="critical">Critical: data or safety at risk</option>
          </SelectField>
        )}
        <TextArea label="Message" required rows={5} maxLength={4000} value={message} onChange={(e) => setMessage(e.target.value)} error={problem} />
        <label style={{ display: "flex", gap: "0.6rem", alignItems: "center" }}>
          <input type="checkbox" checked={includePage} onChange={(e) => setIncludePage(e.target.checked)} />
          <span className="small">Include the page I am on ({window.location.pathname})</span>
        </label>
        <p className="muted small">Visible to you and your organization&apos;s owners and admins. Platform staff see only that a report exists unless your organization grants support access.</p>
        {send.isError && <Notice tone="danger">{errorMessage(send.error)}</Notice>}
      </form>
    </Dialog>
  );
}
