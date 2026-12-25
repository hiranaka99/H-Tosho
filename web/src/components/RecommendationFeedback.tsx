import { useEffect, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Trigger as DialogTrigger } from "@radix-ui/react-dialog";
import {
  ArrowLeft,
  Check,
  FileArchive,
  LibraryBig,
  MessageSquare,
  RotateCcw,
  ThumbsDown,
  ThumbsUp,
  VolumeX,
} from "lucide-react";
import type { DismissReason } from "../../../server/src/contracts/recommendationFeedback";
import type { DoujinSearchResult } from "../lib/api/doujin";
import {
  recommendationLibraryArchives,
  type FeedbackRequest,
  type RecommendationFeedback,
} from "../lib/api/recommendations";
import { artistKey, tagKey } from "../lib/recommendationFeedback";
import { cn } from "../lib/utils";
import { ArchiveFolderBrowser } from "./ArchiveFolderBrowser";
import { Badge, Button, Input, Loading, SegmentedControl } from "./ui";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "./dialog";

const fileNameOf = (filePath: string): string =>
  filePath.split(/[\\/]/).pop() ?? filePath;

const BOILERPLATE_UI_TAGS = new Set([
  "sole female",
  "sole male",
  "mosaic censorship",
  "full censorship",
  "uncensored",
  "decensored",
  "censored",
  "translated",
  "rewrite",
  "digital",
  "multi-work series",
  "story arc",
  "anthology",
  "tankoubon",
  "incomplete",
  "english",
  "japanese",
  "chinese",
  "korean",
  "raw",
  "text cleaned",
  "oneshot",
  "one-shot",
  "original",
]);

function OwnedArchivePicker({
  item,
  pending,
  onBack,
  onConfirm,
  onSkip,
}: {
  item: DoujinSearchResult;
  pending: boolean;
  onBack: () => void;
  onConfirm: (archivePath: string) => void;
  onSkip: () => void;
}) {
  const [mode, setMode] = useState<"search" | "browse">("search");
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [dir, setDir] = useState<string | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query.trim()), 150);
    return () => window.clearTimeout(timer);
  }, [query]);

  const archivesQuery = useQuery({
    queryKey: [
      "recommendation-library-archives",
      item.source,
      item.galleryId,
      debouncedQuery,
    ],
    queryFn: ({ signal }) =>
      recommendationLibraryArchives(
        { source: item.source, galleryId: item.galleryId, q: debouncedQuery },
        { signal }
      ),
    enabled: mode === "search",
    placeholderData: keepPreviousData,
  });

  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <Button
          size="sm"
          variant="ghost"
          className="-ml-2 h-8 px-2 text-muted"
          disabled={pending}
          onClick={onBack}
        >
          <ArrowLeft className="h-3.5 w-3.5" /> Back
        </Button>
        <DialogTitle>Choose your local copy</DialogTitle>
        <DialogDescription className="break-words">
          Link <span className="font-medium text-foreground">{item.title}</span>{" "}
          to a local <span className="font-mono">.cbz</span> so search marks it{" "}
          <span className="font-medium text-foreground">In library</span> too.
        </DialogDescription>
      </div>

      <SegmentedControl
        items={[
          { id: "search", label: "Search library" },
          { id: "browse", label: "Browse folders" },
        ]}
        value={mode}
        onChange={setMode}
        label="How to find your local archive"
        className="w-full"
        itemClassName="flex-1 text-xs"
      />

      {mode === "search" && (
        <div className="space-y-2">
          <Input
            aria-label="Filter library archives"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter by title, artist, folder, or filename…"
            disabled={pending}
          />
          {archivesQuery.isPending ? (
            <Loading className="py-4 text-xs">
              Scanning library archives…
            </Loading>
          ) : archivesQuery.isError ? (
            <div className="space-y-2 rounded-lg border border-danger/40 bg-danger/10 p-3 text-xs text-danger">
              <p>
                {archivesQuery.error instanceof Error
                  ? archivesQuery.error.message
                  : String(archivesQuery.error)}
              </p>
              <Button
                size="sm"
                variant="outline"
                onClick={() => void archivesQuery.refetch()}
              >
                Retry
              </Button>
            </div>
          ) : archivesQuery.data.archives.length > 0 ? (
            <>
              <div
                className="max-h-60 space-y-1.5 overflow-y-auto pr-1"
                role="listbox"
                aria-label="Library archives"
              >
                {archivesQuery.data.archives.map((archive) => {
                  const selected = selectedPath === archive.path;
                  const meta = [
                    archive.folder,
                    archive.artists.join(", "),
                    archive.pageCount ? `${archive.pageCount}p` : null,
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  return (
                    <button
                      key={archive.path}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      disabled={pending}
                      title={archive.path}
                      onClick={() => setSelectedPath(archive.path)}
                      className={cn(
                        "flex min-h-11 w-full items-start gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors",
                        selected
                          ? "border-primary bg-primary/10"
                          : "border-border bg-surface hover:border-border-2 hover:bg-surface-2/60"
                      )}
                    >
                      <FileArchive
                        aria-hidden="true"
                        className={cn(
                          "mt-0.5 h-4 w-4 shrink-0",
                          selected ? "text-primary" : "text-success"
                        )}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-1.5">
                          <span className="break-all text-xs font-medium text-foreground">
                            {archive.fileName}
                          </span>
                          {archive.suggested && (
                            <Badge tone="success">Closest match</Badge>
                          )}
                        </span>
                        {meta && (
                          <span className="mt-0.5 block truncate text-xs text-muted">
                            {meta}
                          </span>
                        )}
                      </span>
                      {selected && (
                        <Check
                          aria-hidden="true"
                          className="mt-0.5 h-4 w-4 shrink-0 text-primary"
                        />
                      )}
                    </button>
                  );
                })}
              </div>
              {archivesQuery.data.total >
                archivesQuery.data.archives.length && (
                <p className="text-xs text-muted">
                  Showing {archivesQuery.data.archives.length} of{" "}
                  {archivesQuery.data.total} archives. Type to narrow.
                </p>
              )}
            </>
          ) : (
            <p className="py-3 text-xs text-muted">
              {debouncedQuery
                ? "No library archives match that filter."
                : "No .cbz archives indexed yet. Try Browse folders, or hide without linking."}
            </p>
          )}
        </div>
      )}

      {mode === "browse" && (
        <ArchiveFolderBrowser
          dir={dir}
          onDirChange={setDir}
          onPick={setSelectedPath}
          fileAction="Select"
          selectedPath={selectedPath}
          openFirstRoot
        />
      )}

      {selectedPath && (
        <div
          className="rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-xs"
          title={selectedPath}
        >
          <p className="font-medium text-foreground">
            Selected: {fileNameOf(selectedPath)}
          </p>
          <p className="mt-0.5 truncate font-mono text-2xs text-muted">
            {selectedPath}
          </p>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
        <Button size="sm" variant="ghost" disabled={pending} onClick={onSkip}>
          Hide without linking
        </Button>
        <Button
          size="sm"
          disabled={pending || !selectedPath}
          onClick={() => {
            if (selectedPath) onConfirm(selectedPath);
          }}
        >
          <LibraryBig className="h-4 w-4 shrink-0" />
          Link &amp; hide
        </Button>
      </div>
    </div>
  );
}

export function GalleryFeedbackDialog({
  item,
  feedback,
  pending,
  onClose,
  onAction,
  onDismiss,
}: {
  item: DoujinSearchResult;
  feedback?: RecommendationFeedback;
  pending: boolean;
  onClose: () => void;
  onAction: (request: FeedbackRequest) => void;
  onDismiss?: (reason: DismissReason, archivePath?: string) => void;
}) {
  const [step, setStep] = useState<"menu" | "pick-archive">("menu");
  const liked = feedback?.liked.some(
    (g) => g.source === item.source && g.galleryId === item.galleryId
  );
  const target = { source: item.source, galleryId: item.galleryId };
  const mutedTagKeys = new Set((feedback?.mutedTags ?? []).map(tagKey));
  const mutedArtistKeys = new Set(
    (feedback?.mutedArtists ?? []).map(artistKey)
  );
  const visibleTags = [...new Set(item.tags)]
    .filter((t) => !BOILERPLATE_UI_TAGS.has(tagKey(t)))
    .slice(0, 12);
  const fallbackTags = visibleTags.length
    ? visibleTags
    : [...new Set(item.tags)].slice(0, 8);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <DialogContent
        className={step === "pick-archive" ? "max-w-lg" : "max-w-md"}
      >
        <div className="max-h-[calc(100dvh-2rem)] space-y-4 overflow-y-auto p-4 pr-12 sm:p-5 sm:pr-12">
          {step === "pick-archive" && onDismiss ? (
            <OwnedArchivePicker
              item={item}
              pending={pending}
              onBack={() => setStep("menu")}
              onConfirm={(archivePath) => onDismiss("owned", archivePath)}
              onSkip={() => onDismiss("owned")}
            />
          ) : (
            <>
              <div>
                <DialogTitle>Tune recommendations</DialogTitle>
                <DialogDescription className="mt-1 break-words">
                  {item.title}
                </DialogDescription>
              </div>
              <Button
                variant={liked ? "secondary" : "outline"}
                className="w-full justify-start"
                disabled={pending || !feedback}
                onClick={() =>
                  onAction({ ...target, action: liked ? "unlike" : "like" })
                }
              >
                <ThumbsUp className="h-4 w-4" />
                {liked ? "Undo more like this" : "More like this"}
              </Button>
              {onDismiss && (
                <div className="space-y-2">
                  <p className="text-xs font-medium text-muted">
                    Hide this gallery
                  </p>
                  <Button
                    variant="outline"
                    className="w-full justify-start"
                    disabled={pending}
                    onClick={() => setStep("pick-archive")}
                  >
                    <LibraryBig className="h-4 w-4 shrink-0" />
                    Already have it
                  </Button>
                  <Button
                    variant="outline"
                    className="w-full justify-start"
                    disabled={pending}
                    onClick={() => onDismiss("disliked")}
                  >
                    <ThumbsDown className="h-4 w-4 shrink-0" />
                    Not interested
                  </Button>
                  <p className="text-xs text-muted">
                    Only “Not interested” makes similar galleries less likely.
                  </p>
                </div>
              )}
              {item.artists.length > 0 && (
                <div className="space-y-2">
                  <p className="text-xs font-medium text-muted">
                    Hide all recommendations by an artist
                  </p>
                  {[...new Set(item.artists)].map((artist) => {
                    const muted = mutedArtistKeys.has(artistKey(artist));
                    return (
                      <Button
                        variant="outline"
                        key={artist}
                        className="w-full justify-start"
                        disabled={pending || !feedback}
                        onClick={() =>
                          onAction({
                            ...target,
                            artist,
                            action: muted ? "unmute-artist" : "mute-artist",
                          })
                        }
                      >
                        <VolumeX className="h-4 w-4 shrink-0" />
                        <span className="truncate">
                          {muted ? "Unmute" : "Mute"} {artist}
                        </span>
                      </Button>
                    );
                  })}
                </div>
              )}
              {fallbackTags.length > 0 && (
                <div className="space-y-2">
                  <p className="text-xs font-medium text-muted">
                    Hide recommendations with a tag
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {fallbackTags.map((tag) => {
                      const muted = mutedTagKeys.has(tagKey(tag));
                      return (
                        <Button
                          variant={muted ? "secondary" : "outline"}
                          size="sm"
                          key={tag}
                          className="max-w-full"
                          disabled={pending || !feedback}
                          onClick={() =>
                            onAction({
                              ...target,
                              tag,
                              action: muted ? "unmute-tag" : "mute-tag",
                            })
                          }
                        >
                          <VolumeX className="h-3.5 w-3.5 shrink-0" />
                          <span className="truncate">
                            {muted ? `Unmute ${tag}` : tag}
                          </span>
                        </Button>
                      );
                    })}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function RecommendationFeedbackManager({
  feedback,
  pending,
  onAction,
}: {
  feedback?: RecommendationFeedback;
  pending: boolean;
  onAction: (request: FeedbackRequest) => void;
}) {
  const [open, setOpen] = useState(false);
  if (!feedback) return null;
  const mutedTags = feedback.mutedTags ?? [];
  const count =
    feedback.liked.length + feedback.mutedArtists.length + mutedTags.length;
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button
          size="sm"
          variant="outline"
          className="min-h-9"
          aria-label={`Recommendation feedback${count ? `, ${count} saved preferences` : ""}`}
          title="Manage recommendation feedback"
        >
          <MessageSquare className="h-3.5 w-3.5 shrink-0" /> Feedback{" "}
          {count > 0 && <Badge tone="muted">{count}</Badge>}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-w-lg">
        <div className="max-h-[calc(100dvh-2rem)] space-y-4 overflow-y-auto p-4 sm:p-5">
          <div className="pr-10">
            <DialogTitle>Recommendation feedback</DialogTitle>
            <DialogDescription className="mt-1">
              Manage your saved preferences for future picks.
            </DialogDescription>
          </div>
          {count === 0 && (
            <p className="text-sm text-muted">
              No saved feedback yet. Use a gallery’s feedback controls to choose
              more like it, or mute an artist or tag.
            </p>
          )}
          {feedback.liked.length > 0 && (
            <section>
              <h3 className="mb-1 text-xs font-medium text-muted">
                More like this
              </h3>
              {feedback.liked.map((item) => (
                <div
                  className="flex min-w-0 items-center gap-2 py-1"
                  key={`${item.source}:${item.galleryId}`}
                >
                  <p
                    className="min-w-0 flex-1 truncate text-sm"
                    title={item.title}
                  >
                    {item.title}
                  </p>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={pending}
                    aria-label={`Undo more like ${item.title}`}
                    onClick={() =>
                      onAction({
                        action: "unlike",
                        source: item.source,
                        galleryId: item.galleryId,
                      })
                    }
                  >
                    <RotateCcw className="h-3.5 w-3.5" /> Undo
                  </Button>
                </div>
              ))}
            </section>
          )}
          {feedback.mutedArtists.length > 0 && (
            <section>
              <h3 className="mb-1 text-xs font-medium text-muted">
                Muted artists
              </h3>
              {feedback.mutedArtists.map((artist) => (
                <div
                  className="flex min-w-0 items-center gap-2 py-1"
                  key={artist}
                >
                  <p className="min-w-0 flex-1 truncate text-sm" title={artist}>
                    {artist}
                  </p>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={pending}
                    aria-label={`Unmute ${artist}`}
                    onClick={() =>
                      onAction({
                        action: "unmute-artist",
                        source: "hitomi",
                        galleryId: "artist",
                        artist,
                      })
                    }
                  >
                    Unmute
                  </Button>
                </div>
              ))}
            </section>
          )}
          {mutedTags.length > 0 && (
            <section>
              <h3 className="mb-1 text-xs font-medium text-muted">
                Muted tags
              </h3>
              {mutedTags.map((tag) => (
                <div className="flex min-w-0 items-center gap-2 py-1" key={tag}>
                  <p className="min-w-0 flex-1 truncate text-sm" title={tag}>
                    {tag}
                  </p>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={pending}
                    aria-label={`Unmute tag ${tag}`}
                    onClick={() =>
                      onAction({
                        action: "unmute-tag",
                        source: "hitomi",
                        galleryId: "tag",
                        tag,
                      })
                    }
                  >
                    Unmute
                  </Button>
                </div>
              ))}
            </section>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
