import { Badge } from "@/components/ui/badge";
import { useGetAllKeysQuery } from "@/lib/store";
import { RoutingDecision, RoutingGroup, RoutingMemberHealth, RoutingOverviewGroup, routingStrategyLabel } from "@/lib/types/routing";
import { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

const NS = "http://www.w3.org/2000/svg";
const LEG_MS = 680;
const ROUTE_PAUSE_MS = 220;
const ANSWER_PAUSE_MS = 520;
const PENDING_TIMEOUT_MS = 30000;
const MAX_REPLAY = 3;
const MAX_CLIENTS = 6;
const MAX_TARGETS = 80;

interface TopologyOption {
	id: string;
	groupId: string;
	groupName: string;
	provider: string;
	model: string;
	keyId: string;
	keyName: string;
	cooling: boolean;
}

interface Wire {
	key: string;
	d: string;
	kind: "in" | "out";
	clientKey: string;
	targetId?: string;
}

interface HeldDot {
	dot: SVGCircleElement;
	trace: SVGPathElement;
	atEnd: boolean;
}

const STAGE_CSS = `
.rt-card { background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 14px 16px 12px; }
.rt-top { display: flex; flex-direction: column; gap: 3px; }
.rt-toprow { display: flex; align-items: flex-start; gap: 8px; }
.rt-what { min-width: 0; flex: 1; color: var(--muted-foreground); font-size: 13px; }
.rt-what strong { color: var(--foreground); font-weight: 600; }
.rt-note { margin: 0; color: var(--muted-foreground); font-size: 12px; line-height: 1.45; }
.rt-live { display: inline-flex; align-items: center; gap: 6px; margin-left: 8px; color: var(--muted-foreground); font-size: 11px; white-space: nowrap; }
.rt-live-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--chart-success); }
.rt-live-dot.stale { background: var(--chart-warning); }
.rt-stage { position: relative; display: grid; grid-template-columns: fit-content(max(124px, 15%)) fit-content(max(124px, 15%)) minmax(0, 1fr); column-gap: 56px; align-items: center; padding: 22px 2px; }
.rt-stage > :is(.rt-srcs, .rt-hub, .rt-targets) { min-width: 124px; }
.rt-wires, .rt-flows, .rt-sky { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; pointer-events: none; }
.rt-wires { z-index: 0; }
.rt-flows { z-index: 1; }
.rt-sky { z-index: 2; }
.rt-wires path { fill: none; stroke: var(--border); stroke-width: 1.5; opacity: .72; vector-effect: non-scaling-stroke; transition: opacity .3s, stroke .3s; }
.rt-wires path.live { stroke: var(--foreground); opacity: .9; }
.rt-flow { fill: none; stroke: var(--agent, var(--muted-foreground)); stroke-width: 1.5; stroke-dasharray: 3 5; vector-effect: non-scaling-stroke; opacity: .9; }
.rt-flow.held { opacity: .42; stroke-dasharray: 2 6; }
.rt-sky .rt-pkt { fill: var(--agent, var(--foreground)); stroke: var(--card); stroke-width: 1.4; filter: drop-shadow(0 0 3px color-mix(in srgb, var(--agent, var(--foreground)) 58%, transparent)); }
.rt-sky .rt-pkt.hold { animation: rt-pkt-breathe 1.6s ease-in-out infinite; }
.rt-sky .rt-pkt.back { fill: var(--card); stroke: var(--agent, var(--foreground)); stroke-width: 2; }
.rt-sky .rt-pkt.err { fill: var(--card); stroke: var(--destructive); }
@keyframes rt-pkt-breathe { 0%, 100% { opacity: .62; } 50% { opacity: 1; } }
.rt-srcs { position: relative; z-index: 3; min-width: 0; display: grid; gap: 10px; }
.rt-node { position: relative; z-index: 3; min-width: 0; display: flex; flex-direction: column; align-items: center; gap: 2px; padding: 12px 8px 10px; background: var(--card); border: 1px solid var(--border); border-radius: 12px; text-align: center; }
.rt-node strong { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; font-weight: 600; }
.rt-node small { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted-foreground); font-size: 11px; }
.rt-src { align-items: flex-start; text-align: left; padding: 9px 10px 8px; }
.rt-src-head { display: flex; align-items: center; gap: 7px; min-width: 0; width: 100%; }
.rt-src-head i { width: 7px; height: 7px; flex: none; border-radius: 50%; background: var(--agent); }
.rt-src-head strong { font-size: 12.5px; }
.rt-src small { width: 100%; padding-left: 14px; text-align: left; }
.rt-hub { border-color: var(--foreground); box-shadow: 0 0 0 4px var(--muted); }
.rt-hub-mark { width: 27px; height: 27px; display: grid; place-items: center; border-radius: 9px; background: var(--foreground); color: var(--card); font-size: 12px; font-weight: 700; letter-spacing: -.04em; }
.rt-hub em { margin-top: 5px; padding: 1px 8px; border-radius: 999px; background: var(--foreground); color: var(--card); font-size: 10.5px; font-style: normal; font-weight: 600; }
.rt-targets { position: relative; z-index: 3; min-width: 0; display: grid; align-content: start; gap: 7px; }
.rt-target-group { display: grid; gap: 7px; min-width: 0; }
.rt-target-heading { display: flex; align-items: center; gap: 7px; min-width: 0; color: var(--muted-foreground); font-size: 11px; font-weight: 600; letter-spacing: .06em; text-transform: uppercase; }
.rt-target-heading span:first-child { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rt-target-heading .rule { height: 1px; min-width: 8px; flex: 1; background: var(--border); }
.rt-target-row { position: relative; display: grid; grid-template-columns: 8px minmax(0, 1fr) auto; align-items: center; column-gap: 9px; min-width: 0; padding: 9px 12px; background: var(--card); border: 1px solid var(--border); border-radius: 10px; transition: border-color .3s, opacity .3s, background-color .3s; }
.rt-target-row.active { border-color: var(--foreground); background: color-mix(in srgb, var(--card) 92%, var(--foreground)); }
.rt-target-row.cooling { border-style: dashed; border-color: color-mix(in srgb, var(--destructive) 55%, var(--border)); }
.rt-target-row .dot { width: 8px; height: 8px; border-radius: 50%; border: 1.5px solid var(--muted-foreground); }
.rt-target-row .dot.ok { border-color: var(--chart-success); background: var(--chart-success); }
.rt-target-row .dot.bad { border-color: var(--destructive); background: var(--destructive); }
.rt-target-row .model { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font: 500 11.5px/1.5 var(--font-mono, ui-monospace); }
.rt-target-row .key { color: var(--muted-foreground); }
.rt-foot { display: flex; align-items: center; justify-content: space-between; gap: 10px 20px; flex-wrap: wrap; padding-top: 10px; border-top: 1px solid var(--border); }
.rt-cap { flex: 1 1 20em; min-height: 40px; display: flex; align-items: center; margin: 0; color: var(--foreground); font-size: 12.5px; line-height: 1.45; }
.rt-stats { display: flex; gap: 18px; color: var(--muted-foreground); font-size: 11px; }
.rt-stats span { display: flex; flex-direction: column; }
.rt-stats b { color: var(--foreground); font-size: 18px; line-height: 1.2; font-weight: 650; font-variant-numeric: tabular-nums; }
@media (prefers-reduced-motion: reduce) { .rt-sky .rt-pkt.hold { animation: none; } .rt-wires path, .rt-target-row { transition: none; } }
@media (max-width: 760px) { .rt-stage { column-gap: 30px; } }
@media (max-width: 560px) { .rt-stage { grid-template-columns: 1fr 1fr; column-gap: 28px; row-gap: 26px; padding: 16px 0; } .rt-stage > :is(.rt-srcs, .rt-hub, .rt-targets) { min-width: 0; } .rt-targets { grid-column: 1 / -1; padding-left: 22px; } .rt-stats { gap: 14px; } }
`;

const PALETTE = ["#d97757", "#bd8638", "#a59234", "#5aa66c", "#25a98f", "#00a6b0", "#2e9fc9", "#5e95d7", "#858ad7", "#a47fca", "#bb77b1"];

function memberKey(provider: string, model: string): string {
	return `${provider}|${model}`;
}

function clientKeyOf(decision: RoutingDecision): string {
	return `${decision.client_ip || ""}|${decision.user_agent || ""}`;
}

function colorOf(key: string): string {
	let hash = 0;
	for (let index = 0; index < key.length; index += 1) hash = (hash * 31 + key.charCodeAt(index)) | 0;
	return PALETTE[Math.abs(hash) % PALETTE.length];
}

function displayIP(ip: string): string {
	if (!ip) return "—";
	if (ip.includes(":")) {
		const parts = ip.split(":");
		return parts.length > 4 ? `${parts.slice(0, 3).join(":")}…${parts[parts.length - 1]}` : ip;
	}
	return ip;
}

export default function RoutingTopology({
	groups,
	overviewGroups,
	membersHealth,
	decisions,
}: {
	groups: RoutingGroup[];
	overviewGroups: Map<string, RoutingOverviewGroup>;
	membersHealth: RoutingMemberHealth[];
	decisions: RoutingDecision[];
}) {
	const { t } = useTranslation("models");
	const { data: allKeys } = useGetAllKeysQuery();
	const stageRef = useRef<HTMLDivElement | null>(null);
	const wiresRef = useRef<SVGSVGElement | null>(null);
	const flowsRef = useRef<SVGSVGElement | null>(null);
	const skyRef = useRef<SVGSVGElement | null>(null);
	const sourceRefs = useRef(new Map<string, HTMLDivElement>());
	const hubRef = useRef<HTMLDivElement | null>(null);
	const targetRefs = useRef(new Map<string, HTMLDivElement>());
	const wiresDataRef = useRef<Wire[]>([]);
	const wiresRefData = useRef<Wire[]>([]);
	const measureRef = useRef<() => void>(() => undefined);
	const activeWireCountsRef = useRef(new Map<string, number>());
	const tracesRef = useRef(new Map<string, Set<SVGPathElement>>());
	const heldRef = useRef(new Map<string, HeldDot>());
	const latestRef = useRef(new Map<string, RoutingDecision>());
	const resolversRef = useRef(new Map<string, (decision: RoutingDecision) => void>());
	const startedRef = useRef<Set<string> | null>(null);
	const optionsRef = useRef<TopologyOption[]>([]);
	const generationRef = useRef(0);
	const [wires, setWires] = useState<Wire[]>([]);
	const [liveKeys, setLiveKeys] = useState<Set<string>>(new Set());

	const keysByProvider = new Map<string, { id: string; name: string }[]>();
	for (const key of allKeys ?? []) {
		if (key.enabled === false) continue;
		const bucket = keysByProvider.get(String(key.provider)) ?? [];
		bucket.push({ id: key.key_id, name: key.name });
		keysByProvider.set(String(key.provider), bucket);
	}

	const options: TopologyOption[] = [];
	const optionGroups: { groupId: string; groupName: string; provider: string; options: TopologyOption[] }[] = [];
	for (const group of groups) {
		const health = membersHealth.filter((member) => member.group_id === group.id);
		const cooling = new Set(health.filter((member) => member.cooling).map((member) => memberKey(member.provider, member.model)));
		const byProvider = new Map<string, TopologyOption[]>();
		for (const member of group.members.filter((entry) => entry.enabled)) {
			const pool = keysByProvider.get(member.provider) ?? [];
			const allowed = member.key_ids?.length ? pool.filter((key) => member.key_ids?.includes(key.id)) : pool;
			const bucket = byProvider.get(member.provider) ?? [];
			const isCooling = cooling.has(memberKey(member.provider, member.model));
			if (allowed.length === 0) {
				bucket.push({ id: `${group.id}|${member.provider}|${member.model}|`, groupId: group.id, groupName: group.name, provider: member.provider, model: member.model, keyId: "", keyName: "", cooling: isCooling });
			} else {
				for (const key of allowed) bucket.push({ id: `${group.id}|${member.provider}|${member.model}|${key.id}`, groupId: group.id, groupName: group.name, provider: member.provider, model: member.model, keyId: key.id, keyName: key.name, cooling: isCooling });
			}
			byProvider.set(member.provider, bucket);
		}
		for (const [provider, bucket] of byProvider) {
			options.push(...bucket);
			optionGroups.push({ groupId: group.id, groupName: group.name, provider, options: bucket });
		}
	}
	optionsRef.current = options;

	const clients = new Map<string, { key: string; ip: string; userAgent: string }>();
	for (const decision of decisions) {
		const key = clientKeyOf(decision);
		if (!clients.has(key)) clients.set(key, { key, ip: decision.client_ip ?? "", userAgent: decision.user_agent ?? "" });
	}
	const clientList = [...clients.values()].slice(0, MAX_CLIENTS);
	const latestDecision = decisions[0];
	const modelNames = [...new Set(decisions.map((decision) => decision.requested_model).filter(Boolean))].slice(0, 3);
	const latestTargets = new Map<string, RoutingDecision>();
	for (const decision of decisions) {
		const optionId = decisionOptionId(decision, options);
		if (optionId && !latestTargets.has(optionId)) latestTargets.set(optionId, decision);
	}

	useLayoutEffect(() => {
		let frame = 0;
		const measure = () => {
			if (frame) cancelAnimationFrame(frame);
			frame = requestAnimationFrame(() => {
				const stage = stageRef.current;
				if (!stage) return;
				const rect = stage.getBoundingClientRect();
				if (!rect.width) return;
				const next: Wire[] = [];
				const seen = new Set<string>();
				const hub = hubRef.current?.getBoundingClientRect();
				if (!hub) return;
				for (const decision of decisions) {
					const sourceKey = clientKeyOf(decision);
					const source = sourceRefs.current.get(sourceKey);
					if (source) {
						const box = source.getBoundingClientRect();
						const key = `in|${sourceKey}`;
						if (!seen.has(key)) {
							seen.add(key);
							next.push({ key, kind: "in", clientKey: sourceKey, d: connectorPath(box.right - rect.left, (box.top + box.bottom) / 2 - rect.top, hub.left - rect.left, (hub.top + hub.bottom) / 2 - rect.top) });
						}
					}
					const targetId = decisionOptionId(decision, optionsRef.current);
					const target = targetId ? targetRefs.current.get(targetId) : undefined;
					if (target) {
						const box = target.getBoundingClientRect();
						const key = `out|${targetId}`;
						if (!seen.has(key)) {
							seen.add(key);
							next.push({ key, kind: "out", clientKey: sourceKey, targetId, d: connectorPath(hub.right - rect.left, (hub.top + hub.bottom) / 2 - rect.top, box.left - rect.left, (box.top + box.bottom) / 2 - rect.top) });
						}
					}
				}
				wiresDataRef.current = next;
				wiresRefData.current = next;
				const box = `0 0 ${rect.width} ${rect.height}`;
				for (const svg of [wiresRef.current, flowsRef.current, skyRef.current]) svg?.setAttribute("viewBox", box);
				for (const wire of next) for (const trace of tracesRef.current.get(wire.key) ?? []) trace.setAttribute("d", wire.d);
				for (const held of heldRef.current.values()) {
					const length = held.trace.getTotalLength();
					const point = held.trace.getPointAtLength(held.atEnd ? length : 0);
					moveDot(held.dot, point.x, point.y);
				}
				setWires((current) => (current.length === next.length && current.every((wire, index) => wire.key === next[index]?.key && wire.d === next[index]?.d) ? current : next));
			});
		};
		measureRef.current = measure;
		measure();
		const observer = new ResizeObserver(measure);
		if (stageRef.current) observer.observe(stageRef.current);
		for (const anchor of [...sourceRefs.current.values(), ...targetRefs.current.values()]) observer.observe(anchor);
		if (hubRef.current) observer.observe(hubRef.current);
		return () => {
			observer.disconnect();
			if (frame) cancelAnimationFrame(frame);
		};
		// The wire graph is intentionally measured from the current DOM anchors.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [decisions, options.map((option) => option.id).join("|")]);

	useLayoutEffect(() => {
		return () => {
			generationRef.current += 1;
			tracesRef.current.clear();
			heldRef.current.clear();
			resolversRef.current.clear();
			activeWireCountsRef.current.clear();
			wiresRefData.current = [];
			skyRef.current?.replaceChildren();
			flowsRef.current?.replaceChildren();
		};
	}, []);

	function traceFor(wire: Wire, color: string): SVGPathElement | null {
		const flows = flowsRef.current;
		if (!flows) return null;
		const trace = document.createElementNS(NS, "path");
		trace.setAttribute("class", "rt-flow");
		trace.setAttribute("d", wire.d);
		trace.style.setProperty("--agent", color);
		flows.appendChild(trace);
		const active = tracesRef.current.get(wire.key) ?? new Set<SVGPathElement>();
		active.add(trace);
		tracesRef.current.set(wire.key, active);
		return trace;
	}

	function setHeld(requestId: string, dot: SVGCircleElement, trace: SVGPathElement, atEnd: boolean) {
		heldRef.current.set(requestId, { dot, trace, atEnd });
		trace.classList.add("held");
		const length = trace.getTotalLength();
		const point = trace.getPointAtLength(atEnd ? length : 0);
		moveDot(dot, point.x, point.y);
	}

	function clearHeld(requestId: string) {
		heldRef.current.delete(requestId);
	}

	function createDot(color: string): SVGCircleElement {
		const dot = document.createElementNS(NS, "circle");
		dot.setAttribute("class", "rt-pkt");
		dot.setAttribute("r", "4.5");
		dot.style.setProperty("--agent", color);
		dot.setAttribute("fill", color);
		skyRef.current?.appendChild(dot);
		return dot;
	}

	function setLive(keys: string[], active: boolean) {
		setLiveKeys((current) => {
			const next = new Set(current);
			for (const key of keys) {
				const count = activeWireCountsRef.current.get(key) ?? 0;
				const nextCount = active ? count + 1 : Math.max(0, count - 1);
				if (nextCount) activeWireCountsRef.current.set(key, nextCount);
				else activeWireCountsRef.current.delete(key);
				if (nextCount) next.add(key);
				else next.delete(key);
			}
			return next;
		});
	}

	function animate(ms: number, generation: number, step: (progress: number) => void): Promise<boolean> {
		return new Promise((resolve) => {
			const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
			if (reduced) {
				step(1);
				resolve(generation === generationRef.current);
				return;
			}
			const start = performance.now();
			const tick = (now: number) => {
				if (generation !== generationRef.current) {
					resolve(false);
					return;
				}
				const progress = Math.min(1, (now - start) / ms);
				step(progress);
				if (progress >= 1) resolve(true);
				else requestAnimationFrame(tick);
			};
			requestAnimationFrame(tick);
		});
	}

	function awaitResolution(decision: RoutingDecision): Promise<RoutingDecision | null> {
		const current = latestRef.current.get(decision.request_id);
		if (current && current.status !== "pending") return Promise.resolve(current);
		return new Promise((resolve) => {
			const timer = window.setTimeout(() => {
				resolversRef.current.delete(decision.request_id);
				resolve(null);
			}, PENDING_TIMEOUT_MS);
			resolversRef.current.set(decision.request_id, (next) => {
				window.clearTimeout(timer);
				resolve(next);
			});
		});
	}

	function outboundFor(decision: RoutingDecision): Wire | undefined {
		const targetId = decisionOptionId(decision, optionsRef.current);
		return targetId ? wiresRefData.current.find((wire) => wire.key === `out|${targetId}`) : undefined;
	}

	async function waitForOutbound(decision: RoutingDecision, generation: number): Promise<Wire | undefined> {
		const deadline = performance.now() + 4000;
		let outbound = outboundFor(decision);
		while (!outbound && performance.now() < deadline && generation === generationRef.current) {
			await wait(80);
			outbound = outboundFor(decision);
		}
		return outbound;
	}

	async function runFlow(decision: RoutingDecision, generation: number) {
		const sourceKey = clientKeyOf(decision);
		const inbound = wiresRefData.current.find((wire) => wire.key === `in|${sourceKey}`);
		if (!inbound) return;
		const dot = createDot(colorOf(sourceKey));
		const traces: SVGPathElement[] = [];
		const live = new Set<string>();
		let settled = decision;
		let outbound: Wire | undefined;
		const fly = async (wire: Wire, reverse: boolean) => {
			const trace = traceFor(wire, colorOf(sourceKey));
			if (!trace) return false;
			traces.push(trace);
			live.add(wire.key);
			setLive([wire.key], true);
			const length = trace.getTotalLength();
			const complete = await animate(LEG_MS, generation, (progress) => {
				const point = trace.getPointAtLength((reverse ? 1 - progress : progress) * length);
				moveDot(dot, point.x, point.y);
			});
			setLive([wire.key], false);
			live.delete(wire.key);
			return complete;
		};
		try {
			if (!(await fly(inbound, false)) || generation !== generationRef.current) return;
			const inboundTrace = traces[traces.length - 1];
			dot.classList.add("hold");
			setHeld(decision.request_id, dot, inboundTrace, true);
			// The selected provider can already be present while the gateway is
			// still waiting for the upstream response. Keep the dot at Bifrost
			// until this request leaves pending, so every request has a visible
			// ingress-to-router phase before it travels to a target.
			if (decision.status === "pending") {
				const next = await awaitResolution(decision);
				if (next) settled = next;
			}
			outbound = await waitForOutbound(settled, generation);
			if (outbound) {
				clearHeld(decision.request_id);
				await wait(ROUTE_PAUSE_MS);
				if (!(await fly(outbound, false)) || generation !== generationRef.current) return;
				const targetTrace = traces[traces.length - 1];
				setHeld(decision.request_id, dot, targetTrace, true);
				if (settled.status === "failed") dot.classList.add("err");
				await wait(ANSWER_PAUSE_MS);
				clearHeld(decision.request_id);
				dot.classList.remove("hold");
				dot.classList.add("back");
				await fly(outbound, true);
			}
			if (settled.status === "failed") dot.classList.add("err");
			clearHeld(decision.request_id);
			dot.classList.remove("hold");
			dot.classList.add("back");
			await fly(inbound, true);
		} finally {
			clearHeld(decision.request_id);
			for (const key of live) setLive([key], false);
			for (const trace of traces) {
				trace.remove();
				for (const [key, active] of tracesRef.current) {
					active.delete(trace);
					if (!active.size) tracesRef.current.delete(key);
				}
			}
			dot.remove();
		}
	}

	function flowReady(decision: RoutingDecision) {
		if (!wiresRefData.current.some((wire) => wire.key === `in|${clientKeyOf(decision)}`)) return false;
		if (decision.status === "pending") return true;
		const targetId = decisionOptionId(decision, optionsRef.current);
		return Boolean(targetId && wiresRefData.current.some((wire) => wire.key === `out|${targetId}`));
	}

	useLayoutEffect(() => {
		for (const decision of decisions) {
			latestRef.current.set(decision.request_id, decision);
			if (decision.status !== "pending") {
				const resolver = resolversRef.current.get(decision.request_id);
				if (resolver) {
					resolversRef.current.delete(decision.request_id);
					resolver(decision);
				}
			}
		}
		if (startedRef.current === null) startedRef.current = new Set();
		const fresh = decisions
			.map((decision, index) => ({ decision, animationId: animationIdOf(decision, index) }))
			.filter(({ animationId }) => !startedRef.current?.has(animationId))
			.filter(({ decision }) => flowReady(decision))
			.slice(0, MAX_REPLAY);
		for (const { animationId } of fresh) startedRef.current.add(animationId);
		for (const { decision } of fresh.reverse()) void runFlow(decision, generationRef.current);
		if (startedRef.current.size > 400) {
			const active = new Set(decisions.map((decision, index) => animationIdOf(decision, index)));
			for (const id of [...startedRef.current]) if (!active.has(id)) startedRef.current.delete(id);
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [decisions, allKeys, wires, options.map((option) => option.id).join("|")]);

	const requestCount = decisions.length;
	const reroutedCount = decisions.filter((decision) => decision.attempts > 1).length;
	const errorCount = decisions.filter((decision) => decision.status === "failed").length;

	return (
		<div className="space-y-3">
			<style>{STAGE_CSS}</style>
			<div className="rt-card">
				<div className="rt-top">
					<div className="rt-toprow">
						<div className="rt-what">
							<strong>{t("routingEngine.board.groupsTitle")}</strong>
							<span className="rt-live"><i className="rt-live-dot" />{t("routingEngine.board.stream.live", { defaultValue: "live, as the gateway decides" })}</span>
						</div>
					</div>
					<p className="rt-note">{t("routingEngine.board.groupsHint")}</p>
				</div>
				<div ref={stageRef} className="rt-stage">
					<svg ref={wiresRef} className="rt-wires" aria-hidden="true">
						{wires.map((wire) => <path key={wire.key} d={wire.d} className={liveKeys.has(wire.key) ? "live" : undefined} />)}
					</svg>
					<svg ref={flowsRef} className="rt-flows" aria-hidden="true" />
					<div className="rt-srcs">
						{clientList.length === 0 && <span className="text-muted-foreground text-xs">{t("routingEngine.board.noClients")}</span>}
						{clientList.map((client) => (
							<div key={client.key} ref={(element) => { if (element) { sourceRefs.current.set(client.key, element); measureRef.current(); } else sourceRefs.current.delete(client.key); }} className="rt-node rt-src" style={{ "--agent": colorOf(client.key) } as React.CSSProperties}>
								<div className="rt-src-head"><i /><strong title={client.userAgent || "—"}>{client.userAgent || "—"}</strong></div>
								<small title={client.ip || "—"}>{displayIP(client.ip)}</small>
							</div>
						))}
					</div>
					<div ref={(element) => { hubRef.current = element; if (element) measureRef.current(); }} className="rt-node rt-hub">
						<div className="rt-hub-mark">BF</div>
						<strong>Bifrost</strong>
						<small title={modelNames.join(", ")}>{modelNames.length ? modelNames.join(" · ") : t("routingEngine.board.inbound")}</small>
						{latestDecision && <em>{latestDecision.group_name || routingStrategyLabel(latestDecision.strategy)}</em>}
					</div>
					<div className="rt-targets">
						{optionGroups.length === 0 && <span className="text-muted-foreground text-xs">{t("routingEngine.board.noMembers")}</span>}
						{optionGroups.flatMap((group) => group.options).slice(0, MAX_TARGETS).length > 0 && optionGroups.map((group) => (
							<div key={`${group.groupId}|${group.provider}`} className="rt-target-group">
								<div className="rt-target-heading"><span>{group.provider}</span><Badge variant="outline" className="text-[9.5px]">{group.groupName}</Badge><span className="rule" /></div>
								{group.options.map((option) => {
									const active = latestTargets.has(option.id);
									return <div key={option.id} ref={(element) => { if (element) { targetRefs.current.set(option.id, element); measureRef.current(); } else targetRefs.current.delete(option.id); }} className={`rt-target-row${active ? " active" : ""}${option.cooling ? " cooling" : ""}`}>
										<span className={`dot ${option.cooling ? "bad" : "ok"}`} />
										<span className="model" title={`${option.model} · ${option.keyName || "—"}`}>{option.model}<span className="key"> · {option.keyName || "—"}</span></span>
										{option.cooling && <Badge variant="destructive" className="text-[10px]">{t("routingEngine.health.cooling")}</Badge>}
									</div>;
								})}
							</div>
						))}
					</div>
					<svg ref={skyRef} className="rt-sky" aria-hidden="true" />
				</div>
				<div className="rt-foot">
					<p className="rt-cap">{latestDecision ? `${latestDecision.requested_model} → ${latestDecision.served_provider || latestDecision.selected_provider}/${latestDecision.served_model || latestDecision.selected_model}` : t("routingEngine.board.activityEmpty")}</p>
					<div className="rt-stats">
						<span><b>{requestCount}</b>{t("routingEngine.board.requests", { defaultValue: "requests" })}</span>
						<span><b>{reroutedCount}</b>{t("routingEngine.board.rerouted", { defaultValue: "rerouted" })}</span>
						<span><b>{errorCount}</b>{t("routingEngine.board.errors", { defaultValue: "errors" })}</span>
					</div>
				</div>
			</div>
			<div className="text-muted-foreground flex flex-wrap gap-x-4 gap-y-1 text-[11px]">
				{groups.map((group) => <span key={group.id} className="flex items-center gap-1.5"><span className="text-foreground font-medium">{group.name}</span>{routingStrategyLabel(group.strategy)}<span>{overviewGroups.get(group.id)?.healthy_count ?? 0}/{overviewGroups.get(group.id)?.member_count ?? group.members.filter((member) => member.enabled).length}</span></span>)}
			</div>
		</div>
	);
}

function animationIdOf(decision: RoutingDecision, index: number): string {
	if (decision.request_id) return decision.request_id;
	return [decision.time, decision.group_id, decision.requested_model, decision.client_ip, decision.user_agent, index].join("|");
}

function wait(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function moveDot(dot: SVGCircleElement, x: number, y: number) {
	dot.setAttribute("transform", `translate(${x.toFixed(1)} ${y.toFixed(1)})`);
}

function connectorPath(x1: number, y1: number, x2: number, y2: number): string {
	const distance = Math.max(28, x2 - x1);
	const control = Math.max(24, distance * 0.42);
	return `M${x1} ${y1} C${x1 + control} ${y1} ${x2 - control} ${y2} ${x2} ${y2}`;
}

function decisionOptionId(decision: RoutingDecision, options: TopologyOption[]): string | undefined {
	const provider = decision.served_provider || decision.selected_provider;
	const model = decision.served_model || decision.selected_model;
	const matching = options.filter((option) => option.groupId === decision.group_id && option.provider === provider && option.model === model);
	const keyId = decision.selected_key_id ?? "";
	if (keyId) return matching.find((option) => option.keyId === keyId)?.id ?? matching.find((option) => !option.keyId)?.id ?? matching[0]?.id;
	return matching.find((option) => !option.keyId)?.id ?? matching[0]?.id;
}
