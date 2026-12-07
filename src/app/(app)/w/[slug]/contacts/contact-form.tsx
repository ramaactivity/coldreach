"use client";

import { useActionState } from "react";
import type { Contact } from "@/lib/contacts";
import type { PipelineStage, CustomField } from "@/lib/workspace-constants";
import { Button } from "@/components/ui/button";
import { FieldLabel, FieldError, Input, Textarea } from "@/components/ui/input";
import { Select, SelectItem } from "@/components/ui/select";
import { DatePicker } from "@/components/ui/date-picker";
import type { ContactFormState } from "./actions";

type Props = {
  pipelineStages: PipelineStage[];
  customFields?: CustomField[];
  initialContact?: Contact;
  initialLeadStageId?: string | null;
  action: (state: ContactFormState, formData: FormData) => Promise<ContactFormState>;
  submitLabel: string;
};

const INITIAL_STATE: ContactFormState = {};

export function ContactForm({
  pipelineStages,
  customFields = [],
  initialContact,
  initialLeadStageId,
  action,
  submitLabel,
}: Props) {
  const [state, formAction, pending] = useActionState(action, INITIAL_STATE);
  const cfValues = (initialContact?.custom_fields ?? {}) as Record<
    string,
    string | number | null
  >;

  return (
    <form action={formAction} className="space-y-6">
      {/* Identity section */}
      <Section title="Contact info">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <FieldLabel htmlFor="email" required>
              Email (primary)
            </FieldLabel>
            <Input
              id="email"
              name="email"
              type="email"
              required
              defaultValue={initialContact?.email}
            />
            <FieldError>{state.fieldErrors?.email}</FieldError>
          </div>
          <div>
            <FieldLabel htmlFor="phone" hint="HP / WhatsApp / direct">Phone</FieldLabel>
            <Input
              id="phone"
              name="phone"
              defaultValue={initialContact?.phone ?? ""}
              placeholder="+62 8xx..."
            />
          </div>
          <div className="sm:col-span-2">
            <FieldLabel htmlFor="alt_emails" hint="comma-separated, optional">
              Email (alternate)
            </FieldLabel>
            <Input
              id="alt_emails"
              name="alt_emails"
              placeholder="email-kedua@example.com, email-ketiga@example.com"
              defaultValue={initialContact?.alt_emails?.join(", ") ?? ""}
            />
            <FieldError>{state.fieldErrors?.alt_emails}</FieldError>
          </div>
          <div>
            <FieldLabel htmlFor="first_name">First name</FieldLabel>
            <Input
              id="first_name"
              name="first_name"
              defaultValue={initialContact?.first_name ?? ""}
            />
          </div>
          <div>
            <FieldLabel htmlFor="last_name">Last name</FieldLabel>
            <Input
              id="last_name"
              name="last_name"
              defaultValue={initialContact?.last_name ?? ""}
            />
          </div>
        </div>
      </Section>

      <Section title="Company">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <FieldLabel htmlFor="company">Company</FieldLabel>
            <Input
              id="company"
              name="company"
              defaultValue={initialContact?.company ?? ""}
            />
          </div>
          <div>
            <FieldLabel htmlFor="position">Position</FieldLabel>
            <Input
              id="position"
              name="position"
              defaultValue={initialContact?.position ?? ""}
            />
          </div>
          <div>
            <FieldLabel htmlFor="website">Website</FieldLabel>
            <Input
              id="website"
              name="website"
              type="url"
              placeholder="https://..."
              defaultValue={initialContact?.website ?? ""}
            />
          </div>
          <div>
            <FieldLabel>Priority</FieldLabel>
            <Select
              name="priority"
              defaultValue={initialContact?.priority ?? "medium"}
            >
              <SelectItem value="low">Low</SelectItem>
              <SelectItem value="medium">Medium</SelectItem>
              <SelectItem value="high">High</SelectItem>
            </Select>
          </div>
        </div>
      </Section>

      <Section title="Telepon & sosial media">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <FieldLabel htmlFor="company_phone" hint="nomor kantor / resepsionis">
              Telepon kantor
            </FieldLabel>
            <Input
              id="company_phone"
              name="company_phone"
              defaultValue={initialContact?.company_phone ?? ""}
              placeholder="+62 21..."
            />
          </div>
          <div>
            <FieldLabel htmlFor="city">Kota</FieldLabel>
            <Input
              id="city"
              name="city"
              defaultValue={initialContact?.city ?? ""}
            />
          </div>
          <div>
            <FieldLabel htmlFor="linkedin_url">LinkedIn</FieldLabel>
            <Input
              id="linkedin_url"
              name="linkedin_url"
              placeholder="https://linkedin.com/in/..."
              defaultValue={initialContact?.linkedin_url ?? ""}
            />
          </div>
          <div>
            <FieldLabel htmlFor="instagram_url">Instagram</FieldLabel>
            <Input
              id="instagram_url"
              name="instagram_url"
              placeholder="https://instagram.com/..."
              defaultValue={initialContact?.instagram_url ?? ""}
            />
          </div>
          <div>
            <FieldLabel htmlFor="facebook_url">Facebook</FieldLabel>
            <Input
              id="facebook_url"
              name="facebook_url"
              placeholder="https://facebook.com/..."
              defaultValue={initialContact?.facebook_url ?? ""}
            />
          </div>
          <div>
            <FieldLabel htmlFor="twitter_url">Twitter / X</FieldLabel>
            <Input
              id="twitter_url"
              name="twitter_url"
              placeholder="https://x.com/..."
              defaultValue={initialContact?.twitter_url ?? ""}
            />
          </div>
        </div>
      </Section>

      <Section title="Pipeline & tags">
        <div className="space-y-4">
          <div>
            <FieldLabel hint="di workspace ini">Lead Stage</FieldLabel>
            <Select
              name="lead_stage_id"
              defaultValue={initialLeadStageId ?? "new"}
            >
              {pipelineStages.map((s) => (
                <SelectItem key={s.id} value={s.id} dotColor={s.color}>
                  {s.name}
                </SelectItem>
              ))}
            </Select>
          </div>
          <div>
            <FieldLabel htmlFor="tags" hint="comma-separated">
              Tags
            </FieldLabel>
            <Input
              id="tags"
              name="tags"
              placeholder="bogor, hr, corporate"
              defaultValue={initialContact?.tags?.join(", ") ?? ""}
            />
          </div>
          <div>
            <FieldLabel htmlFor="notes">Notes</FieldLabel>
            <Textarea
              id="notes"
              name="notes"
              rows={4}
              defaultValue={initialContact?.notes ?? ""}
            />
          </div>
        </div>
      </Section>

      {customFields.length > 0 && (
        <Section title="Custom fields">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {customFields.map((f) => {
              const initialValue =
                cfValues[f.id] !== undefined && cfValues[f.id] !== null
                  ? String(cfValues[f.id])
                  : "";
              const inputName = `cf_${f.id}`;
              const inputId = `cf_${f.id}`;
              return (
                <div
                  key={f.id}
                  className={f.type === "textarea" ? "sm:col-span-2" : ""}
                >
                  <FieldLabel
                    htmlFor={inputId}
                    required={f.required}
                    hint={f.hint}
                  >
                    {f.label}
                  </FieldLabel>
                  {f.type === "textarea" ? (
                    <Textarea
                      id={inputId}
                      name={inputName}
                      rows={3}
                      defaultValue={initialValue}
                      required={f.required}
                    />
                  ) : f.type === "select" ? (
                    <Select
                      name={inputName}
                      defaultValue={initialValue || undefined}
                      placeholder="— Pilih —"
                      required={f.required}
                    >
                      {(f.options ?? []).map((opt) => (
                        <SelectItem key={opt} value={opt}>
                          {opt}
                        </SelectItem>
                      ))}
                    </Select>
                  ) : f.type === "date" ? (
                    <DatePicker
                      name={inputName}
                      value={initialValue}
                      required={f.required}
                    />
                  ) : (
                    <Input
                      id={inputId}
                      name={inputName}
                      type={f.type === "number" ? "number" : "text"}
                      defaultValue={initialValue}
                      required={f.required}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </Section>
      )}

      {state.error && (
        <p className="rounded-lg border border-danger-soft bg-danger-soft p-3 text-xs font-medium text-danger-text">
          {state.error}
        </p>
      )}
      {state.success && (
        <p className="rounded-lg border border-success-soft bg-success-soft p-3 text-xs font-medium text-success-text">
          ✓ Saved
        </p>
      )}

      <div className="flex justify-end pt-2">
        <Button type="submit" loading={pending} disabled={pending}>
          {pending ? "Menyimpan..." : submitLabel}
        </Button>
      </div>
    </form>
  );
}

function Section({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      <p className="mb-3 text-xs font-semibold uppercase tracking-wider text-muted">
        {title}
      </p>
      {children}
    </div>
  );
}
