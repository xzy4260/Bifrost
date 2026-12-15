import RoutingRoutesView from "./views/routingRoutesView";

export default function RoutingRoutesPage() {
	return (
		<div className="mx-auto flex w-full max-w-7xl flex-col gap-4 p-4" data-testid="routing-routes-page">
			<RoutingRoutesView />
		</div>
	);
}
