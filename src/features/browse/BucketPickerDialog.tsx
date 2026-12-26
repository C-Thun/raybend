/** 选中/旗标照片共用的加桶入口；创建与加入走同一份照片身份。 */
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { addPhotosToBucket, createPhotoBucket, listPhotoBuckets, type AssetIdentity, type PhotoBucket } from "../../api/organization.ts";
import { Button } from "../../components/ui/Button.tsx";
import { Dialog } from "../../components/ui/Dialog.tsx";
import { Input } from "../../components/ui/Form.tsx";
import { t } from "../../i18n/index.ts";

export function BucketPickerDialog(props: {
  open: boolean;
  photos: readonly AssetIdentity[];
  onClose: () => void;
  onDone: (count: number) => void;
}) {
  const [buckets, setBuckets] = createSignal<PhotoBucket[]>([]);
  const [query, setQuery] = createSignal("");
  const [name, setName] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  createEffect(() => {
    if (!props.open) return;
    setName(""); setQuery(""); setError(null);
    let active = true;
    void listPhotoBuckets()
      .then((list) => { if (active) setBuckets(list); })
      .catch((reason: unknown) => { if (active) setError(String(reason)); });
    onCleanup(() => { active = false; });
  });
  /** 桶多的时候要能搜（规格 §7「搜索/选择已有桶，或新建桶并加入」）。 */
  const visible = createMemo(() => {
    const text = query().trim().toLowerCase();
    if (text === "") return buckets();
    return buckets().filter((bucket) => bucket.name.toLowerCase().includes(text));
  });
  async function add(bucketId?: number): Promise<void> {
    if (busy() || props.photos.length === 0) return;
    setBusy(true); setError(null);
    try {
      // 已有桶：只加成员；新桶：创建与加入同一事务，失败不留空桶
      const count = bucketId !== undefined
        ? await addPhotosToBucket(bucketId, [...props.photos])
        : (await createPhotoBucket(name().trim(), { groups: [] }, [...props.photos])).added;
      props.onDone(count);
      props.onClose();
    } catch (reason) { setError(String(reason)); }
    finally { setBusy(false); }
  }
  return <Dialog open={props.open} onOpenChange={(open) => { if (!open && !busy()) props.onClose(); }} title={t("org.chooseBucket")}
    description={t("org.addCount").replace("{n}", String(props.photos.length))}>
    <Input value={query()} onInput={(event) => setQuery(event.currentTarget.value)}
      placeholder={t("org.searchBuckets")} aria-label={t("org.searchBuckets")} class="mb-2 w-full" />
    <div class="flex max-h-64 flex-col gap-1 overflow-y-auto">
      <For each={visible()} fallback={<p class="text-fg-3">{buckets().length === 0 ? t("org.emptyBuckets") : t("org.noBucketMatch")}</p>}>
        {(bucket) => <button type="button" disabled={busy()} class="rounded-ui bg-surface-bar px-3 py-2 text-left hover:bg-state-hover disabled:opacity-50"
          onClick={() => void add(bucket.id)}>{bucket.name}</button>}
      </For>
    </div>
    <div class="mt-3 flex gap-2">
      <Input value={name()} maxLength={80} class="min-w-0 flex-1"
        onInput={(event) => setName(event.currentTarget.value)} placeholder={t("org.bucketName")} aria-label={t("org.bucketName")} />
      <Button variant="primary" disabled={busy() || !name().trim()} onClick={() => void add()}>{t("org.createAndAdd")}</Button>
    </div>
    <Show when={error()}><p role="alert" class="mt-2 text-danger">{error()}</p></Show>
  </Dialog>;
}
