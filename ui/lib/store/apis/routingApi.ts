import { ModelNameAvailability, RoutingGroup, RoutingGroupPayload, RoutingMemberHealth, RoutingOverview } from "@/lib/types/routing";
import { baseApi } from "./baseApi";

// Routing groups, routes and the node-local dashboard. The endpoints live under
// /api/routing (transports/bifrost-http/handlers/routing.go).
//
// Tag types are registered here rather than in baseApi so the routing slice owns
// its own cache keys.
const routingBaseApi = baseApi.enhanceEndpoints({
	addTagTypes: ["RoutingGroups", "RoutingOverview"],
});

export interface GetRoutingOverviewArgs {
	limit?: number;
}

export interface RoutingGroupMutationArgs {
	id: string;
	payload: RoutingGroupPayload;
}

export interface SetRoutingGroupEnabledArgs {
	id: string;
	enabled: boolean;
}

export const routingApi = routingBaseApi.injectEndpoints({
	endpoints: (builder) => ({
		// Groups
		getRoutingGroups: builder.query<RoutingGroup[], void>({
			query: () => "/routing/groups",
			transformResponse: (response: { groups?: RoutingGroup[] }) => response.groups ?? [],
			providesTags: ["RoutingGroups"],
		}),

		getRoutingGroup: builder.query<RoutingGroup, string>({
			query: (id) => `/routing/groups/${encodeURIComponent(id)}`,
			providesTags: ["RoutingGroups"],
		}),

		createRoutingGroup: builder.mutation<RoutingGroup, RoutingGroupPayload>({
			query: (payload) => ({
				url: "/routing/groups",
				method: "POST",
				body: normalizeRoutingGroupPayload(payload),
			}),
			// The catalog lists a group's virtual model as a read-only row, so it
			// has to be pulled again whenever groups change.
			invalidatesTags: ["RoutingGroups", "RoutingOverview", "Models"],
		}),

		updateRoutingGroup: builder.mutation<RoutingGroup, RoutingGroupMutationArgs>({
			query: ({ id, payload }) => ({
				url: `/routing/groups/${encodeURIComponent(id)}`,
				method: "PUT",
				body: normalizeRoutingGroupPayload(payload),
			}),
			invalidatesTags: ["RoutingGroups", "RoutingOverview", "Models"],
		}),

		deleteRoutingGroup: builder.mutation<{ id: string; deleted: boolean }, string>({
			query: (id) => ({
				url: `/routing/groups/${encodeURIComponent(id)}`,
				method: "DELETE",
			}),
			invalidatesTags: ["RoutingGroups", "RoutingOverview", "Models"],
		}),

		setRoutingGroupEnabled: builder.mutation<RoutingGroup, SetRoutingGroupEnabledArgs>({
			query: ({ id, enabled }) => ({
				url: `/routing/groups/${encodeURIComponent(id)}/enabled`,
				method: "PATCH",
				body: { enabled },
			}),
			invalidatesTags: ["RoutingGroups", "RoutingOverview", "Models"],
		}),

		// Model-name uniqueness check behind the create/edit form.
		checkRoutingModelName: builder.query<ModelNameAvailability, { model_name: string; exclude_group_id?: string }>({
			query: (body) => ({
				url: "/routing/model-name-available",
				method: "POST",
				body,
			}),
			keepUnusedDataFor: 0,
		}),

		// Dashboard / health
		getRoutingOverview: builder.query<RoutingOverview, GetRoutingOverviewArgs>({
			query: ({ limit }) => ({
				url: "/routing/overview",
				params: { limit },
			}),
			providesTags: ["RoutingOverview"],
		}),

		getRoutingMemberHealth: builder.query<RoutingMemberHealth[], void>({
			query: () => "/routing/members/health",
			transformResponse: (response: { members?: RoutingMemberHealth[] }) => response.members ?? [],
			providesTags: ["RoutingOverview"],
		}),
	}),
});

function normalizeRoutingGroupPayload(payload: RoutingGroupPayload): RoutingGroupPayload {
	return {
		...payload,
		members: payload.members.map((member, index) => ({
			...member,
			weight: Number.isFinite(member.weight) ? Math.round(member.weight * 10) / 10 : 1,
			position: index + 1,
		})),
	};
}

export const {
	useGetRoutingGroupsQuery,
	useGetRoutingGroupQuery,
	useCreateRoutingGroupMutation,
	useUpdateRoutingGroupMutation,
	useDeleteRoutingGroupMutation,
	useSetRoutingGroupEnabledMutation,
	useCheckRoutingModelNameQuery,
	useLazyCheckRoutingModelNameQuery,
	useGetRoutingOverviewQuery,
	useGetRoutingMemberHealthQuery,
} = routingApi;
