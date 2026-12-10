import { rpc } from "@/lib/rpc";

export type CaptionSnippet = {
  id: string;
  name: string;
  body: string;
  updatedAt: string;
};

export type SnippetResult =
  | { success: true; snippet: CaptionSnippet }
  | { success: false; error: string };

export const SNIPPETS_QUERY_KEY = ["caption-snippets"] as const;

export function listSnippets(): Promise<CaptionSnippet[]> {
  return rpc<CaptionSnippet[]>("snippets.listSnippets");
}

export function createSnippet(input: { name?: string; body: string }): Promise<SnippetResult> {
  return rpc<SnippetResult>("snippets.createSnippet", input);
}

export function updateSnippet(id: string, input: { name?: string; body: string }): Promise<SnippetResult> {
  return rpc<SnippetResult>("snippets.updateSnippet", id, input);
}

export function deleteSnippet(id: string): Promise<{ success: boolean; error?: string }> {
  return rpc<{ success: boolean; error?: string }>("snippets.deleteSnippet", id);
}
