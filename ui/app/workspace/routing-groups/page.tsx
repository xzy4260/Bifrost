import RoutingGroupsView from "./views/routingGroupsView";

export default function RoutingGroupsPage() {
	return (
		<div className="mx-auto flex w-full max-w-7xl flex-col gap-4 p-4" data-testid="routing-groups-page">
			<RoutingGroupsView />
		</div>
	);
}
