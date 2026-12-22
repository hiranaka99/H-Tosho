import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { IdentifyModal } from "../../components/IdentifyModal";
import type { MatchSuggestion, MatchUpdate } from "../../lib/api/home";
import { series } from "../../lib/api/series";
import { currentKavita } from "../../lib/identifyCurrent";
import { isIdentifyCurrentLoading } from "../../lib/identifyGating";
import { useStableCallback } from "../../lib/useStableCallback";
import { queryKeys } from "../../lib/queryKeys";

/** Open Identify on the suggested candidate or the series' existing match. */
export const SeriesReview = React.memo(function SeriesReview({
  item,
  onClose,
}: {
  item: MatchSuggestion | MatchUpdate;
  onClose: () => void;
}) {
  const current = useQuery({
    queryKey: queryKeys.series(item.seriesId),
    queryFn: ({ signal }) => series(item.seriesId, { signal }),
  });
  const details = React.useMemo(
    () => currentKavita(current.data, item.name),
    [current.data, item.name]
  );
  const retry = useStableCallback(() => void current.refetch());
  const candidate = React.useMemo(
    () =>
      "candidate" in item
        ? item.candidate
        : {
            providerId: item.providerId,
            providerSeriesId: item.providerSeriesId,
            title: item.candidateTitle,
            type: "MANGA",
            score: item.score ?? 1,
            ...(item.candidateCoverUrl
              ? { coverUrl: item.candidateCoverUrl }
              : {}),
          },
    [item]
  );
  return (
    <IdentifyModal
      seriesId={item.seriesId}
      initialCandidate={candidate}
      current={details}
      currentLoading={isIdentifyCurrentLoading({
        isPending: current.isPending,
        isFetching: current.isFetching,
        hasData: current.data !== undefined,
      })}
      currentError={current.isError ? current.error.message : null}
      onRetryCurrent={retry}
      match={current.data?.match ?? null}
      currentCover={item.cover}
      onClose={onClose}
    />
  );
});
