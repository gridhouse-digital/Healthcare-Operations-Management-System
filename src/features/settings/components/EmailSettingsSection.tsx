import { useState } from "react";
import { Save } from "lucide-react";
import { Button } from "@/components/ui/button";
import { toast } from "@/hooks/useToast";
import { useEmailSettings, useSaveEmailSettings } from "../hooks/useTenantSettings";

// Same shape the database CHECK constraint accepts.
const EMAIL_RE = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;

/** Reply-To for emails sent on this agency's behalf (invites, resets, offers). */
export function EmailSettingsSection() {
  const { data, isLoading, error } = useEmailSettings();
  const save = useSaveEmailSettings();
  // null = untouched, so the field shows the saved value until the admin edits it.
  const [draft, setDraft] = useState<string | null>(null);
  const replyTo = draft ?? data?.email_reply_to ?? "";

  const trimmed = replyTo.trim();
  const invalid = trimmed !== "" && (trimmed.length > 254 || !EMAIL_RE.test(trimmed));
  const disabled = isLoading || Boolean(error) || data?.migrationRequired === true;

  async function handleSave() {
    if (invalid) return;
    try {
      await save.mutateAsync({ email_reply_to: trimmed });
      setDraft(null);
      toast.success("Email settings saved");
    } catch (err) {
      console.error("Email settings save failed", err);
      toast.error("Failed to save email settings");
    }
  }

  return (
    <div className="saas-card p-6 space-y-4">
      <div>
        <p className="text-sm font-medium text-foreground">Email</p>
        <p className="text-xs text-muted-foreground mt-0.5">
          Emails to your staff and applicants are sent in your organization's name from the
          platform's no-reply address. Set where replies should go.
        </p>
      </div>

      {data?.migrationRequired && (
        <div className="rounded-md border border-accent-2/30 bg-accent-2/12 p-3">
          <p className="text-sm font-medium text-accent-2">
            Email settings require the `20261204000001_tenant_email_reply_to.sql` migration.
          </p>
        </div>
      )}

      {error && (
        <div className="rounded-md border border-destructive/20 bg-destructive/8 p-3">
          <p className="text-sm font-medium text-destructive">Failed to load email settings.</p>
        </div>
      )}

      <div className="max-w-md">
        <label className="form-label" htmlFor="email-reply-to">Reply-to address</label>
        <input
          id="email-reply-to"
          type="email"
          value={replyTo}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="hr@your-agency.com (optional)"
          disabled={disabled}
          aria-invalid={invalid}
          className="saas-input"
        />
        {invalid ? (
          <p className="mt-1 text-xs text-destructive">Enter a valid email address, or leave it empty.</p>
        ) : (
          <p className="mt-1 text-xs text-muted-foreground">Leave empty for no reply-to.</p>
        )}
      </div>

      <Button onClick={() => void handleSave()} disabled={disabled || invalid || save.isPending} size="sm">
        <Save size={14} strokeWidth={2} />
        {save.isPending ? "Saving…" : "Save email settings"}
      </Button>
    </div>
  );
}
