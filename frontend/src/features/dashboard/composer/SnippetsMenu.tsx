import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bookmark, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  createSnippet,
  deleteSnippet,
  listSnippets,
  SNIPPETS_QUERY_KEY,
  type CaptionSnippet,
} from "@/api/snippets";
import { cn } from "@/lib/utils";
import { Popover } from "./Popover";

type Props = {
  /** Composer draft scope (one library per workspace). */
  scope: string;
  /** Current caption, offered as "Save caption". */
  caption: string;
  onInsert: (body: string) => void;
};

const inputClass =
  "h-9 w-full rounded-lg border border-input bg-bg px-3 text-sm text-text placeholder:text-text-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/20";

/**
 * Saved captions and hashtag sets. Click one to insert it at the cursor;
 * save the current caption (or any text) for next time.
 */
export function SnippetsMenu({ scope, caption, onInsert }: Props) {
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [body, setBody] = useState("");
  const anchorRef = useRef<HTMLButtonElement>(null);
  const queryClient = useQueryClient();
  const key = [...SNIPPETS_QUERY_KEY, scope];

  const q = useQuery({ queryKey: key, queryFn: listSnippets, enabled: open, staleTime: 60_000 });
  const snippets = q.data ?? [];

  const save = useMutation({
    mutationFn: createSnippet,
    onSuccess: (res) => {
      if (!res.success) {
        toast.error(res.error);
        return;
      }
      queryClient.setQueryData<CaptionSnippet[]>(key, (prev) =>
        [...(prev ?? []), res.snippet].sort((a, b) => a.name.localeCompare(b.name)),
      );
      setAdding(false);
      setName("");
      setBody("");
      toast.success("Snippet saved");
    },
    onError: () => toast.error("Couldn't save the snippet. Try again."),
  });

  const remove = useMutation({
    mutationFn: deleteSnippet,
    onMutate: (id) => {
      const prev = queryClient.getQueryData<CaptionSnippet[]>(key);
      queryClient.setQueryData<CaptionSnippet[]>(key, (list) => (list ?? []).filter((s) => s.id !== id));
      return { prev };
    },
    onError: (_e, _id, ctx) => {
      if (ctx?.prev) queryClient.setQueryData(key, ctx.prev);
      toast.error("Couldn't delete the snippet. Try again.");
    },
  });

  const startAdding = () => {
    setBody(caption.trim());
    setName("");
    setAdding(true);
  };

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className={cn(
          "inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-text-muted transition-colors hover:bg-bg-muted hover:text-text touch:h-11",
          open && "bg-bg-muted text-text",
        )}
      >
        <Bookmark className="size-4" aria-hidden />
        Saved
      </button>
      <Popover
        open={open}
        onClose={() => {
          setOpen(false);
          setAdding(false);
        }}
        anchorRef={anchorRef}
        title="Saved captions and hashtags"
        width={380}
      >
        <div className="space-y-3">
          {q.isLoading ? (
            <p className="text-sm text-text-muted">Loading…</p>
          ) : q.isError ? (
            <p className="text-sm text-danger" role="alert">
              Couldn't load your snippets.{" "}
              <button type="button" className="font-medium underline" onClick={() => void q.refetch()}>
                Try again
              </button>
            </p>
          ) : snippets.length === 0 && !adding ? (
            <p className="text-sm text-text-muted">
              Save hashtag sets, sign-offs and links you use often, then add them to any post in one click.
            </p>
          ) : (
            <ul className="max-h-64 space-y-1 overflow-y-auto" aria-label="Saved snippets">
              {snippets.map((s) => (
                <li key={s.id} className="group flex items-start gap-1">
                  <button
                    type="button"
                    onClick={() => {
                      onInsert(s.body);
                      setOpen(false);
                    }}
                    className="min-w-0 flex-1 rounded-lg px-2.5 py-2 text-left hover:bg-bg-muted"
                  >
                    <span className="block truncate text-sm font-medium text-text">{s.name}</span>
                    <span className="block truncate text-xs text-text-muted">{s.body}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => remove.mutate(s.id)}
                    aria-label={`Delete ${s.name}`}
                    className="mt-1.5 inline-flex size-7 shrink-0 items-center justify-center rounded-md text-text-muted opacity-70 hover:bg-bg-muted hover:text-danger group-hover:opacity-100"
                  >
                    <Trash2 className="size-3.5" aria-hidden />
                  </button>
                </li>
              ))}
            </ul>
          )}

          {adding ? (
            <form
              className="space-y-2 border-t border-border pt-3"
              onSubmit={(e) => {
                e.preventDefault();
                if (!body.trim() || save.isPending) return;
                save.mutate({ name, body });
              }}
            >
              <label htmlFor="snippet-name" className="sr-only">
                Name
              </label>
              <input
                id="snippet-name"
                value={name}
                maxLength={60}
                onChange={(e) => setName(e.target.value)}
                placeholder="Name (optional), e.g. Launch hashtags"
                className={inputClass}
              />
              <label htmlFor="snippet-body" className="sr-only">
                Text
              </label>
              <textarea
                id="snippet-body"
                value={body}
                maxLength={5000}
                rows={4}
                onChange={(e) => setBody(e.target.value)}
                placeholder="#hashtags, a sign-off or a link"
                className="w-full rounded-lg border border-input bg-bg px-3 py-2 text-sm text-text placeholder:text-text-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/20"
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setAdding(false)}
                  className="h-8 rounded-lg px-3 text-xs font-medium text-text-muted hover:bg-bg-muted hover:text-text"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={!body.trim() || save.isPending}
                  className="h-8 rounded-lg bg-accent px-3 text-xs font-semibold text-accent-foreground hover:bg-accent-hover disabled:opacity-50"
                >
                  {save.isPending ? "Saving…" : "Save"}
                </button>
              </div>
            </form>
          ) : (
            <button
              type="button"
              onClick={startAdding}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-bg px-3 text-xs font-medium text-text hover:bg-bg-muted"
            >
              <Plus className="size-3.5" aria-hidden />
              {caption.trim() ? "Save this caption" : "New snippet"}
            </button>
          )}
        </div>
      </Popover>
    </>
  );
}
