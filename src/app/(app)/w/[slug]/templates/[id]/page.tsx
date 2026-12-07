import { notFound } from "next/navigation";
import Link from "next/link";
import { ArrowLeft, Paperclip } from "lucide-react";
import { getWorkspaceBySlug } from "@/lib/workspaces";
import { getTemplateById } from "@/lib/templates";
import { TemplateForm } from "../template-form";
import { updateTemplate, deleteTemplate, type TemplateFormState } from "../actions";
import { AttachmentsManager } from "./attachments-manager";
import { ConfirmSubmitButton } from "@/components/ui/confirm-submit-button";
import { createClient } from "@/lib/supabase/server";
import { Card } from "@/components/ui/card";

export default async function TemplateEditPage({
  params,
}: {
  params: Promise<{ slug: string; id: string }>;
}) {
  const { slug, id } = await params;

  const workspace = await getWorkspaceBySlug(slug);
  if (!workspace) notFound();

  const template = await getTemplateById(id);
  if (!template) notFound();

  // templates.times_used is never incremented (showed "0" for templates sent
  // 1,000+ times); count real sends instead.
  const supabase = await createClient();
  const { count: sentCount, error: countErr } = await supabase
    .from("queue_recipients")
    .select("id", { count: "exact", head: true })
    .eq("template_id", id)
    .not("sent_at", "is", null);
  if (countErr) throw new Error(`template send count: ${countErr.message}`);

  async function updateAction(_prev: TemplateFormState, formData: FormData) {
    "use server";
    return await updateTemplate(id, slug, _prev, formData);
  }

  async function deleteAction() {
    "use server";
    await deleteTemplate(id, slug);
  }

  return (
    <div className="mx-auto w-full max-w-7xl px-6 py-8 lg:px-8">
      <Link
        href={`/w/${slug}/templates`}
        className="mb-4 inline-flex items-center gap-1.5 text-sm text-muted transition-colors hover:text-ink"
      >
        <ArrowLeft className="h-3.5 w-3.5" />
        Kembali ke template
      </Link>

      <div className="mb-6 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-ink">
            {template.name}
          </h1>
          <p className="mt-1 text-sm text-muted">
            {template.category ? (
              <span className="capitalize">{template.category}</span>
            ) : (
              "—"
            )}
            <span className="mx-2">·</span>
            <span>terkirim {(sentCount ?? 0).toLocaleString("id-ID")} kali</span>
          </p>
        </div>
        <form action={deleteAction}>
          <ConfirmSubmitButton
            variant="destructive"
            size="sm"
            title="Hapus template ini?"
            description="Template tidak bisa dipakai lagi di antrean. Riwayat kiriman tetap tersimpan."
          >
            Hapus
          </ConfirmSubmitButton>
        </form>
      </div>

      <Card className="p-6">
        <TemplateForm
          initialTemplate={template}
          action={updateAction}
          submitLabel="Save Changes"
          slug={slug}
          workspace={{
            signature_data: workspace.signature_data,
            color_theme: workspace.color_theme,
          }}
        />
      </Card>

      {/* Attachments */}
      <div className="mt-8">
        <div className="mb-3 flex items-center gap-2">
          <Paperclip className="h-4 w-4 text-muted" />
          <h2 className="text-base font-semibold text-ink">
            Attachments
          </h2>
        </div>
        <p className="mb-4 text-sm text-muted">
          PDF / image lampiran untuk email. Max 5 MB per file. Dilampirkan
          otomatis di tiap email yang pakai template ini.
        </p>
        <AttachmentsManager
          templateId={id}
          slug={slug}
          attachments={template.attachments}
        />
      </div>
    </div>
  );
}
