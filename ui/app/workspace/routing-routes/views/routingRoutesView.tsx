import FullPageLoader from "@/components/fullPageLoader";
import { LoadErrorView } from "@/components/loadErrorView";
import PageTitle from "@/components/pageTitle";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useGetRoutingGroupsQuery, useGetRoutingMemberHealthQuery, useGetRoutingOverviewQuery } from "@/lib/store";
import { RoutingDecision, RoutingStreamPayload } from "@/lib/types/routing";
import { getEndpointUrl } from "@/lib/utils/port";
import { showLoadError } from "@/lib/utils/loadError";
import { Link, useNavigate } from "@tanstack/react-router";
import { ArrowRight } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import RoutingOverviewStrip from "../../routing-groups/views/routingOverviewStrip";
import RoutingTopology from "./routingTopology";

const DECISION_LIMIT = 30;
const ACTIVITY_LIMIT = 6;

function statusDotClass(decision: RoutingDecision): string {
	if (decision.status === "failed") return "bg-destructive";
	if (decision.status === "pending") return "bg-muted-foreground/40";
	return "bg-emerald-500";
}

/**
 * The routing board: a live picture of what the routing engine is doing.
 * Model groups are the only place routing is configured; this page never
 * writes. Counters, topology and decisions arrive over the server-sent
 * /api/routing/stream feed, which the server wakes whenever runtime state
 * moves, so the view is live without polling.
 */
export default function RoutingRoutesView() {
	const { t } = useTranslation("models");
	const navigate = useNavigate();

	// The queries only supply the first paint; the stream replaces them and
	// keeps the board current from then on.
	const { data: groupsData, isLoading: isGroupsLoading, error: groupsError, refetch: refetchGroups } = useGetRoutingGroupsQuery();
	const { data: overviewData, isLoading: isOverviewLoading } = useGetRoutingOverviewQuery({ limit: DECISION_LIMIT });
	const { data: healthData } = useGetRoutingMemberHealthQuery();
	const [live, setLive] = useState<RoutingStreamPayload | null>(null);
	const [streamState, setStreamState] = useState<"connecting" | "live" | "stale">("connecting");
	const [lastFrameAt, setLastFrameAt] = useState<number | null>(null);

	useEffect(() => {
		const source = new EventSource(getEndpointUrl("/api/routing/stream"), { withCredentials: true });
		source.onopen = () => setStreamState("live");
		source.onerror = () => setStreamState("stale");
		source.onmessage = (event: MessageEvent<string>) => {
			try {
				const payload = JSON.parse(event.data) as RoutingStreamPayload;
				if (payload?.overview) {
					setLive(payload);
					setStreamState("live");
					setLastFrameAt(Date.now());
				}
			} catch {
				// A malformed frame is harmless: the next snapshot replaces it.
			}
		};
		return () => source.close();
	}, []);

	const groupList = live?.groups ?? groupsData ?? [];
	const overview = live?.overview ?? overviewData;
	const membersHealth = live?.members_health ?? healthData ?? [];
	const overviewGroups = new Map((overview?.groups ?? []).map((group) => [group.id, group]));
	const decisions = overview?.decisions ?? [];

	if (!live && (isGroupsLoading || isOverviewLoading)) return <FullPageLoader />;

	if (!live && showLoadError(groupsError, groupsData)) {
		return <LoadErrorView entity="routing groups" error={groupsError} onRetry={() => void refetchGroups()} testId="routing-board-load-error" />;
	}

	return (
		<>
			<PageTitle title={t("routingEngine.board.title")}>{t("routingEngine.board.description")}</PageTitle>

			<RoutingOverviewStrip overview={overview} />

			<section className="space-y-3">
				<div className="flex flex-wrap items-baseline justify-between gap-2">
					<div className="flex min-w-0 items-center gap-2">
						<h2 className="text-sm font-medium">{t("routingEngine.board.groupsTitle")}</h2>
						<span
							className="text-muted-foreground inline-flex items-center gap-1.5 text-[11px]"
							title={lastFrameAt ? new Date(lastFrameAt).toLocaleTimeString() : undefined}
						>
							<span className={`h-1.5 w-1.5 rounded-full ${streamState === "live" ? "bg-emerald-500" : streamState === "stale" ? "bg-amber-500" : "bg-muted-foreground/50"}`} />
							{t(`routingEngine.board.stream.${streamState}`)}
						</span>
					</div>
					<p className="text-muted-foreground text-xs">{t("routingEngine.board.groupsHint")}</p>
				</div>
				{groupList.length === 0 ? (
					<div className="flex flex-col items-center gap-3 rounded-sm border py-10 text-center" data-testid="routing-board-empty">
						<p className="text-muted-foreground text-sm">{t("routingEngine.board.emptyTitle")}</p>
						<Button asChild>
							<Link to="/workspace/routing-groups">{t("routingEngine.board.emptyCta")}</Link>
						</Button>
					</div>
				) : (
					<RoutingTopology groups={groupList} overviewGroups={overviewGroups} membersHealth={membersHealth} decisions={decisions} />
				)}
			</section>

			<section className="space-y-3">
				<div className="flex flex-wrap items-baseline justify-between gap-2">
					<h2 className="text-sm font-medium">{t("routingEngine.board.activityTitle")}</h2>
					<p className="text-muted-foreground text-xs">{t("routingEngine.board.activityHint")}</p>
				</div>
				{decisions.length === 0 ? (
					<p className="text-muted-foreground rounded-sm border px-3 py-4 text-xs" data-testid="routing-board-no-activity">
						{t("routingEngine.board.activityEmpty")}
					</p>
				) : (
					<div className="flex flex-wrap gap-2" data-testid="routing-board-activity">
						{decisions.slice(0, ACTIVITY_LIMIT).map((decision) => (
							<div key={decision.request_id} className="bg-card/40 flex items-center gap-2 rounded-full border px-3 py-1 text-xs" title={decision.request_id}>
								<span className={`h-1.5 w-1.5 shrink-0 rounded-full ${statusDotClass(decision)}`} />
								<span className="text-muted-foreground">{new Date(decision.time).toLocaleTimeString()}</span>
								<span className="max-w-[160px] truncate font-mono">{decision.requested_model}</span>
								<ArrowRight className="text-muted-foreground/60 h-3 w-3 shrink-0" />
								<span className="max-w-[200px] truncate font-mono">
									{decision.served_provider || decision.selected_provider}/{decision.served_model || decision.selected_model}
								</span>
								{decision.selected_key_name && (
									<span className="text-muted-foreground max-w-[110px] truncate" title={decision.selected_key_name}>
										{decision.selected_key_name}
									</span>
								)}
								<Badge variant="outline" className="text-[10px]">
									{decision.group_name}
								</Badge>
								{decision.sticky_hit && <Badge variant="secondary" className="text-[10px]">{t("routingEngine.board.stickyHit")}</Badge>}
								{decision.attempts > 1 && (
									<span className="text-muted-foreground">
										{t("routingEngine.board.attempts", { count: decision.attempts })}
									</span>
								)}
							</div>
						))}
					</div>
				)}
			</section>

			<Button variant="ghost" size="sm" className="self-start" onClick={() => void navigate({ to: "/workspace/routing-groups" })}>
				{t("routingEngine.board.manageCta")}
				<ArrowRight className="h-4 w-4" />
			</Button>
		</>
	);
}
