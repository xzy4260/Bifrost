// Package handlers provides HTTP request handlers for the Bifrost HTTP transport.
// This file contains the routing-group and route CRUD endpoints plus the
// read-only overview/health/test endpoints of the routing engine.
package handlers

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/bytedance/sonic"
	"github.com/fasthttp/router"
	"github.com/google/uuid"
	"github.com/maximhq/bifrost/core/schemas"
	"github.com/maximhq/bifrost/framework/configstore"
	configstoreTables "github.com/maximhq/bifrost/framework/configstore/tables"
	"github.com/maximhq/bifrost/plugins/routing"
	"github.com/maximhq/bifrost/transports/v2/bifrost-http/lib"
	"github.com/valyala/fasthttp"
)

// ErrRoutingPluginUnavailable marks a RoutingManager call that could not reach
// the routing plugin. Writes still succeed in the config store; the runtime
// refresh is what is skipped.
var ErrRoutingPluginUnavailable = errors.New("routing plugin unavailable")

// RoutingManager applies routing-group and route edits to the running plugin
// and answers the read-only dashboard queries.
type RoutingManager interface {
	ReloadRoutingGroup(ctx context.Context, id string) error
	RemoveRoutingGroup(ctx context.Context, id string) error
	ReloadRoute(ctx context.Context, id string) error
	RemoveRoute(ctx context.Context, id string) error
	RoutingOverview(limit int) routing.Overview
	RoutingMemberHealth() []routing.MemberHealth
	RoutingChanges() <-chan struct{}
	RoutingTestMatch(model, provider, virtualKeyID string) routing.RouteTestResult
	RoutingModelNameTaken(modelName, excludeGroupID string) bool
}

// RoutingHandler manages the routing API.
type RoutingHandler struct {
	manager     RoutingManager
	configStore configstore.ConfigStore
}

// NewRoutingHandler creates a routing handler.
func NewRoutingHandler(manager RoutingManager, configStore configstore.ConfigStore) (*RoutingHandler, error) {
	if manager == nil {
		return nil, fmt.Errorf("routing manager is required")
	}
	if configStore == nil {
		return nil, fmt.Errorf("config store is required")
	}
	return &RoutingHandler{manager: manager, configStore: configStore}, nil
}

// MemberPayload is one member in a create/update request.
type MemberPayload struct {
	Provider string   `json:"provider"`
	Model    string   `json:"model"`
	Weight   *float64 `json:"weight,omitempty"`
	Position int      `json:"position"`
	Enabled  *bool    `json:"enabled,omitempty"`
	// KeyIDs limits the member to specific provider keys; empty uses them all.
	KeyIDs []string `json:"key_ids,omitempty"`
}

// CreateRoutingGroupRequest is the body of POST /api/routing/groups.
type CreateRoutingGroupRequest struct {
	Name              string `json:"name"`
	ModelName         string `json:"model_name"`
	Description       string `json:"description"`
	Strategy          string `json:"strategy"`
	StickyEnabled     *bool  `json:"sticky_enabled,omitempty"`
	StickyTTLSeconds  *int   `json:"sticky_ttl_seconds,omitempty"`
	StickyHeader      string `json:"sticky_header"`
	StickyFingerprint *bool  `json:"sticky_fingerprint,omitempty"`
	Enabled           *bool  `json:"enabled,omitempty"`
	// ModelContext is the context window advertised for the group's virtual
	// model. Omitted or null leaves it unset.
	ModelContext *int `json:"model_context,omitempty"`
	// MaxOutputTokens is the output ceiling advertised for the group's virtual
	// model. Omitted or null leaves it unset.
	MaxOutputTokens *int            `json:"max_output_tokens,omitempty"`
	Members         []MemberPayload `json:"members"`
}

// UpdateRoutingGroupRequest is the body of PUT /api/routing/groups/:id.
type UpdateRoutingGroupRequest = CreateRoutingGroupRequest

// CreateRouteRequest is the body of POST /api/routing/routes.
type CreateRouteRequest struct {
	Name              string  `json:"name"`
	Priority          int     `json:"priority"`
	Position          int     `json:"position"`
	Enabled           *bool   `json:"enabled,omitempty"`
	MatchModel        string  `json:"match_model"`
	MatchProvider     *string `json:"match_provider,omitempty"`
	MatchVirtualKeyID *string `json:"match_virtual_key_id,omitempty"`
	TargetGroupID     string  `json:"target_group_id"`
}

// UpdateRouteRequest is the body of PUT /api/routing/routes/:id.
type UpdateRouteRequest = CreateRouteRequest

// RegisterRoutes registers every routing endpoint.
func (h *RoutingHandler) RegisterRoutes(r *router.Router, middlewares ...schemas.BifrostHTTPMiddleware) {
	wrap := func(handler fasthttp.RequestHandler) fasthttp.RequestHandler {
		return lib.ChainMiddlewares(handler, middlewares...)
	}

	r.Handle(fasthttp.MethodGet, "/api/routing/groups", wrap(h.listGroups))
	r.Handle(fasthttp.MethodPost, "/api/routing/groups", wrap(h.createGroup))
	r.Handle(fasthttp.MethodGet, "/api/routing/groups/{group_id}", wrap(h.getGroup))
	r.Handle(fasthttp.MethodPut, "/api/routing/groups/{group_id}", wrap(h.updateGroup))
	r.Handle(fasthttp.MethodDelete, "/api/routing/groups/{group_id}", wrap(h.deleteGroup))
	r.Handle(fasthttp.MethodPatch, "/api/routing/groups/{group_id}/enabled", wrap(h.setGroupEnabled))
	r.Handle(fasthttp.MethodPost, "/api/routing/model-name-available", wrap(h.modelNameAvailable))

	r.Handle(fasthttp.MethodGet, "/api/routing/routes", wrap(h.listRoutes))
	r.Handle(fasthttp.MethodPost, "/api/routing/routes", wrap(h.createRoute))
	r.Handle(fasthttp.MethodPut, "/api/routing/routes/{route_id}", wrap(h.updateRoute))
	r.Handle(fasthttp.MethodDelete, "/api/routing/routes/{route_id}", wrap(h.deleteRoute))
	r.Handle(fasthttp.MethodPost, "/api/routing/routes/test", wrap(h.testRoute))

	r.Handle(fasthttp.MethodGet, "/api/routing/overview", wrap(h.overview))
	r.Handle(fasthttp.MethodGet, "/api/routing/stream", wrap(h.stream))
	r.Handle(fasthttp.MethodGet, "/api/routing/decisions", wrap(h.decisions))
	r.Handle(fasthttp.MethodGet, "/api/routing/members/health", wrap(h.memberHealth))
}

func (h *RoutingHandler) listGroups(ctx *fasthttp.RequestCtx) {
	groups, err := h.configStore.GetRoutingGroups(ctx)
	if err != nil {
		SendError(ctx, fasthttp.StatusInternalServerError, "Failed to list routing groups: "+err.Error())
		return
	}
	if groups == nil {
		groups = []configstoreTables.TableRoutingGroup{}
	}
	SendJSON(ctx, map[string]interface{}{"groups": groups})
}

func (h *RoutingHandler) getGroup(ctx *fasthttp.RequestCtx) {
	id := ctx.UserValue("group_id").(string)
	group, err := h.configStore.GetRoutingGroup(ctx, id)
	if err != nil {
		sendRoutingStoreError(ctx, "routing group", err)
		return
	}
	SendJSON(ctx, group)
}

func (h *RoutingHandler) createGroup(ctx *fasthttp.RequestCtx) {
	var req CreateRoutingGroupRequest
	if err := sonic.Unmarshal(ctx.PostBody(), &req); err != nil {
		SendError(ctx, fasthttp.StatusBadRequest, "Invalid JSON")
		return
	}
	group, err := buildGroupFromRequest(&req)
	if err != nil {
		SendError(ctx, fasthttp.StatusBadRequest, err.Error())
		return
	}
	group.ID = uuid.NewString()
	if h.manager.RoutingModelNameTaken(group.ModelName, "") {
		SendError(ctx, fasthttp.StatusConflict, fmt.Sprintf("model name %q is already used by another routing group", group.ModelName))
		return
	}
	if err := h.configStore.CreateRoutingGroup(ctx, group); err != nil {
		sendRoutingStoreError(ctx, "routing group", err)
		return
	}
	h.reloadGroup(ctx, group.ID)
	SendJSONWithStatus(ctx, group, fasthttp.StatusCreated)
}

func (h *RoutingHandler) updateGroup(ctx *fasthttp.RequestCtx) {
	id := ctx.UserValue("group_id").(string)
	var req UpdateRoutingGroupRequest
	if err := sonic.Unmarshal(ctx.PostBody(), &req); err != nil {
		SendError(ctx, fasthttp.StatusBadRequest, "Invalid JSON")
		return
	}
	existing, err := h.configStore.GetRoutingGroup(ctx, id)
	if err != nil {
		sendRoutingStoreError(ctx, "routing group", err)
		return
	}
	group, err := buildGroupFromRequest(&req)
	if err != nil {
		SendError(ctx, fasthttp.StatusBadRequest, err.Error())
		return
	}
	group.ID = existing.ID
	group.ConfigVersion = existing.ConfigVersion
	group.CreatedAt = existing.CreatedAt
	if h.manager.RoutingModelNameTaken(group.ModelName, existing.ID) {
		SendError(ctx, fasthttp.StatusConflict, fmt.Sprintf("model name %q is already used by another routing group", group.ModelName))
		return
	}
	if err := h.configStore.UpdateRoutingGroup(ctx, group); err != nil {
		sendRoutingStoreError(ctx, "routing group", err)
		return
	}
	h.reloadGroup(ctx, group.ID)
	SendJSON(ctx, group)
}

func (h *RoutingHandler) deleteGroup(ctx *fasthttp.RequestCtx) {
	id := ctx.UserValue("group_id").(string)
	if err := h.configStore.DeleteRoutingGroup(ctx, id); err != nil {
		var referenced *configstore.GroupReferencedError
		if errors.As(err, &referenced) {
			SendError(ctx, fasthttp.StatusConflict, "This routing group is still targeted by one or more routes. Delete or retarget those routes first.")
			return
		}
		sendRoutingStoreError(ctx, "routing group", err)
		return
	}
	if err := h.manager.RemoveRoutingGroup(ctx, id); err != nil && !errors.Is(err, ErrRoutingPluginUnavailable) {
		SendError(ctx, fasthttp.StatusInternalServerError, "Routing group deleted, but refreshing the routing engine failed: "+err.Error())
		return
	}
	SendJSON(ctx, map[string]interface{}{"id": id, "deleted": true})
}

func (h *RoutingHandler) setGroupEnabled(ctx *fasthttp.RequestCtx) {
	id := ctx.UserValue("group_id").(string)
	var req struct {
		Enabled *bool `json:"enabled"`
	}
	if err := sonic.Unmarshal(ctx.PostBody(), &req); err != nil || req.Enabled == nil {
		SendError(ctx, fasthttp.StatusBadRequest, "Body must be {\"enabled\": true|false}")
		return
	}
	if err := h.configStore.SetRoutingGroupEnabled(ctx, id, *req.Enabled); err != nil {
		sendRoutingStoreError(ctx, "routing group", err)
		return
	}
	h.reloadGroup(ctx, id)
	group, err := h.configStore.GetRoutingGroup(ctx, id)
	if err != nil {
		sendRoutingStoreError(ctx, "routing group", err)
		return
	}
	SendJSON(ctx, group)
}

func (h *RoutingHandler) modelNameAvailable(ctx *fasthttp.RequestCtx) {
	var req struct {
		ModelName      string `json:"model_name"`
		ExcludeGroupID string `json:"exclude_group_id"`
	}
	if err := sonic.Unmarshal(ctx.PostBody(), &req); err != nil {
		SendError(ctx, fasthttp.StatusBadRequest, "Invalid JSON")
		return
	}
	name := strings.TrimSpace(req.ModelName)
	if name == "" {
		SendJSON(ctx, map[string]interface{}{"available": false, "reason": "model name is required"})
		return
	}
	if h.manager.RoutingModelNameTaken(name, req.ExcludeGroupID) {
		SendJSON(ctx, map[string]interface{}{"available": false, "reason": "another routing group already uses this model name"})
		return
	}
	SendJSON(ctx, map[string]interface{}{"available": true, "model_name": name})
}

func (h *RoutingHandler) listRoutes(ctx *fasthttp.RequestCtx) {
	routes, err := h.configStore.GetRoutes(ctx)
	if err != nil {
		SendError(ctx, fasthttp.StatusInternalServerError, "Failed to list routes: "+err.Error())
		return
	}
	if routes == nil {
		routes = []configstoreTables.TableRoute{}
	}
	SendJSON(ctx, map[string]interface{}{"routes": routes})
}

func (h *RoutingHandler) createRoute(ctx *fasthttp.RequestCtx) {
	var req CreateRouteRequest
	if err := sonic.Unmarshal(ctx.PostBody(), &req); err != nil {
		SendError(ctx, fasthttp.StatusBadRequest, "Invalid JSON")
		return
	}
	route, err := h.buildRoute(ctx, &req)
	if err != nil {
		SendError(ctx, fasthttp.StatusBadRequest, err.Error())
		return
	}
	route.ID = uuid.NewString()
	if err := h.configStore.CreateRoute(ctx, route); err != nil {
		sendRoutingStoreError(ctx, "route", err)
		return
	}
	h.reloadRoute(ctx, route.ID)
	SendJSONWithStatus(ctx, route, fasthttp.StatusCreated)
}

func (h *RoutingHandler) updateRoute(ctx *fasthttp.RequestCtx) {
	id := ctx.UserValue("route_id").(string)
	var req UpdateRouteRequest
	if err := sonic.Unmarshal(ctx.PostBody(), &req); err != nil {
		SendError(ctx, fasthttp.StatusBadRequest, "Invalid JSON")
		return
	}
	existing, err := h.configStore.GetRoute(ctx, id)
	if err != nil {
		sendRoutingStoreError(ctx, "route", err)
		return
	}
	route, err := h.buildRoute(ctx, &req)
	if err != nil {
		SendError(ctx, fasthttp.StatusBadRequest, err.Error())
		return
	}
	route.ID = existing.ID
	route.CreatedAt = existing.CreatedAt
	if err := h.configStore.UpdateRoute(ctx, route); err != nil {
		sendRoutingStoreError(ctx, "route", err)
		return
	}
	h.reloadRoute(ctx, route.ID)
	SendJSON(ctx, route)
}

func (h *RoutingHandler) deleteRoute(ctx *fasthttp.RequestCtx) {
	id := ctx.UserValue("route_id").(string)
	if err := h.configStore.DeleteRoute(ctx, id); err != nil {
		sendRoutingStoreError(ctx, "route", err)
		return
	}
	if err := h.manager.RemoveRoute(ctx, id); err != nil && !errors.Is(err, ErrRoutingPluginUnavailable) {
		SendError(ctx, fasthttp.StatusInternalServerError, "Route deleted, but refreshing the routing engine failed: "+err.Error())
		return
	}
	SendJSON(ctx, map[string]interface{}{"id": id, "deleted": true})
}

func (h *RoutingHandler) testRoute(ctx *fasthttp.RequestCtx) {
	var req struct {
		Model        string `json:"model"`
		Provider     string `json:"provider"`
		VirtualKeyID string `json:"virtual_key_id"`
	}
	if err := sonic.Unmarshal(ctx.PostBody(), &req); err != nil {
		SendError(ctx, fasthttp.StatusBadRequest, "Invalid JSON")
		return
	}
	if strings.TrimSpace(req.Model) == "" {
		SendError(ctx, fasthttp.StatusBadRequest, "model is required")
		return
	}
	SendJSON(ctx, h.manager.RoutingTestMatch(strings.TrimSpace(req.Model), req.Provider, req.VirtualKeyID))
}

func (h *RoutingHandler) overview(ctx *fasthttp.RequestCtx) {
	limit := 20
	if raw := string(ctx.QueryArgs().Peek("limit")); raw != "" {
		if parsed, err := strconv.Atoi(raw); err == nil && parsed > 0 && parsed <= 500 {
			limit = parsed
		}
	}
	SendJSON(ctx, h.manager.RoutingOverview(limit))
}

func (h *RoutingHandler) decisions(ctx *fasthttp.RequestCtx) {
	limit := 100
	if raw := string(ctx.QueryArgs().Peek("limit")); raw != "" {
		if parsed, err := strconv.Atoi(raw); err == nil && parsed > 0 && parsed <= 500 {
			limit = parsed
		}
	}
	SendJSON(ctx, map[string]interface{}{"decisions": h.manager.RoutingOverview(limit).Decisions})
}

// routingStreamDecisionLimit matches the board's activity window.
const routingStreamDecisionLimit = 30

// routingStreamPayload is one frame of the live routing board feed.
type routingStreamPayload struct {
	Groups        []configstoreTables.TableRoutingGroup `json:"groups"`
	Overview      routing.Overview                      `json:"overview"`
	MembersHealth []routing.MemberHealth                `json:"members_health"`
}

// stream pushes the routing board over server-sent events. Runtime changes
// (a decision starts, settles, a member cools down, configuration reloads)
// wake the writer, so the dashboard is live without polling; a slow burst is
// coalesced into a single frame.
func (h *RoutingHandler) stream(ctx *fasthttp.RequestCtx) {
	ctx.SetContentType("text/event-stream")
	ctx.Response.Header.Set("Cache-Control", "no-cache, no-transform")
	ctx.Response.Header.Set("Connection", "keep-alive")
	ctx.Response.Header.Set("X-Accel-Buffering", "no")

	done := ctx.Done()
	changes := h.manager.RoutingChanges()

	ctx.SetBodyStreamWriter(func(w *bufio.Writer) {
		writeFrame := func() bool {
			readCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			groups, err := h.configStore.GetRoutingGroups(readCtx)
			cancel()
			if err != nil || groups == nil {
				groups = []configstoreTables.TableRoutingGroup{}
			}
			health := h.manager.RoutingMemberHealth()
			if health == nil {
				health = []routing.MemberHealth{}
			}
			payload := routingStreamPayload{
				Groups:        groups,
				Overview:      h.manager.RoutingOverview(routingStreamDecisionLimit),
				MembersHealth: health,
			}
			data, err := sonic.Marshal(payload)
			if err != nil {
				return true
			}
			if _, err := w.WriteString("data: "); err != nil {
				return false
			}
			if _, err := w.Write(data); err != nil {
				return false
			}
			if _, err := w.WriteString("\n\n"); err != nil {
				return false
			}
			return w.Flush() == nil
		}

		if !writeFrame() {
			return
		}
		heartbeat := time.NewTicker(15 * time.Second)
		defer heartbeat.Stop()
		for {
			select {
			case <-done:
				return
			case _, ok := <-changes:
				if !ok {
					return
				}
				// Let the few steps of one request settle before snapshotting.
				time.Sleep(80 * time.Millisecond)
			drain:
				for {
					select {
					case <-changes:
					default:
						break drain
					}
				}
				if !writeFrame() {
					return
				}
			case <-heartbeat.C:
				if _, err := w.WriteString(": keep-alive\n\n"); err != nil {
					return
				}
				if err := w.Flush(); err != nil {
					return
				}
			}
		}
	})
}

func (h *RoutingHandler) memberHealth(ctx *fasthttp.RequestCtx) {
	health := h.manager.RoutingMemberHealth()
	if health == nil {
		health = []routing.MemberHealth{}
	}
	SendJSON(ctx, map[string]interface{}{"members": health})
}

// buildGroupFromRequest validates a create/update payload.
func buildGroupFromRequest(req *CreateRoutingGroupRequest) (*configstoreTables.TableRoutingGroup, error) {
	name := strings.TrimSpace(req.Name)
	if name == "" {
		return nil, errors.New("name is required")
	}
	modelName := strings.TrimSpace(req.ModelName)
	if modelName == "" {
		return nil, errors.New("model_name is required")
	}
	strategy := strings.TrimSpace(req.Strategy)
	if strategy == "" {
		strategy = configstoreTables.RoutingStrategyOrdered
	}
	switch strategy {
	case configstoreTables.RoutingStrategyOrdered, configstoreTables.RoutingStrategyRoundRobin,
		configstoreTables.RoutingStrategyRandom, configstoreTables.RoutingStrategyWeighted:
	default:
		return nil, fmt.Errorf("strategy must be one of ordered, round_robin, random, weighted")
	}
	ttl := 1800
	if req.StickyTTLSeconds != nil {
		ttl = *req.StickyTTLSeconds
	}
	if ttl < routing.MinStickyTTLSeconds || ttl > routing.MaxStickyTTLSeconds {
		return nil, fmt.Errorf("sticky_ttl_seconds must be between %d and %d", routing.MinStickyTTLSeconds, routing.MaxStickyTTLSeconds)
	}
	header := strings.ToLower(strings.TrimSpace(req.StickyHeader))
	if header == "" {
		header = "x-bifrost-session-id"
	}
	if req.ModelContext != nil && *req.ModelContext <= 0 {
		return nil, errors.New("model_context must be a positive token count")
	}
	if req.MaxOutputTokens != nil && *req.MaxOutputTokens <= 0 {
		return nil, errors.New("max_output_tokens must be a positive token count")
	}

	group := &configstoreTables.TableRoutingGroup{
		Name:              name,
		ModelName:         modelName,
		ModelNameKey:      configstoreTables.NormalizeModelNameKey(modelName),
		Description:       strings.TrimSpace(req.Description),
		Strategy:          strategy,
		StickyEnabled:     boolValue(req.StickyEnabled, true),
		StickyTTLSeconds:  ttl,
		StickyHeader:      header,
		StickyFingerprint: boolValue(req.StickyFingerprint, false),
		Enabled:           boolValue(req.Enabled, true),
		ConfigVersion:     1,
		ModelContext:      req.ModelContext,
		MaxOutputTokens:   req.MaxOutputTokens,
	}

	seen := make(map[string]struct{}, len(req.Members))
	for index, payload := range req.Members {
		provider := strings.TrimSpace(payload.Provider)
		model := strings.TrimSpace(payload.Model)
		if provider == "" || model == "" {
			return nil, fmt.Errorf("member %d: provider and model are required", index+1)
		}
		weight := 1.0
		if payload.Weight != nil {
			weight = *payload.Weight
		}
		if weight < 0.1 || weight > 2 || math.Round(weight*10)/10 != weight {
			return nil, fmt.Errorf("member %s/%s: weight must be between 0.1 and 2.0 with at most one decimal place", provider, model)
		}
		key := strings.ToLower(provider) + "|" + model
		if _, duplicate := seen[key]; duplicate {
			return nil, fmt.Errorf("member %s/%s is listed more than once", provider, model)
		}
		seen[key] = struct{}{}
		position := payload.Position
		if position == 0 {
			position = index + 1
		}
		group.Members = append(group.Members, configstoreTables.TableRoutingGroupMember{
			ID:       uuid.NewString(),
			Position: position,
			Provider: provider,
			Model:    model,
			Weight:   weight,
			Enabled:  boolValue(payload.Enabled, true),
			KeyIDs:   trimmedNonEmpty(payload.KeyIDs),
		})
	}
	if len(group.Members) == 0 {
		return nil, errors.New("at least one member is required")
	}
	return group, nil
}

func (h *RoutingHandler) buildRoute(ctx *fasthttp.RequestCtx, req *CreateRouteRequest) (*configstoreTables.TableRoute, error) {
	name := strings.TrimSpace(req.Name)
	if name == "" {
		return nil, errors.New("name is required")
	}
	matchModel := strings.TrimSpace(req.MatchModel)
	if matchModel == "" {
		return nil, errors.New("match_model is required")
	}
	if strings.TrimSpace(req.TargetGroupID) == "" {
		return nil, errors.New("target_group_id is required")
	}
	if _, err := h.configStore.GetRoutingGroup(ctx, req.TargetGroupID); err != nil {
		if errors.Is(err, configstore.ErrNotFound) {
			return nil, errors.New("target_group_id does not reference an existing routing group")
		}
		return nil, err
	}
	route := &configstoreTables.TableRoute{
		Name:          name,
		Priority:      req.Priority,
		Position:      req.Position,
		Enabled:       boolValue(req.Enabled, true),
		MatchModel:    matchModel,
		TargetGroupID: strings.TrimSpace(req.TargetGroupID),
		UpdatedAt:     time.Now(),
	}
	if req.MatchProvider != nil {
		trimmed := strings.TrimSpace(*req.MatchProvider)
		if trimmed != "" {
			route.MatchProvider = &trimmed
		}
	}
	if req.MatchVirtualKeyID != nil {
		trimmed := strings.TrimSpace(*req.MatchVirtualKeyID)
		if trimmed != "" {
			route.MatchVirtualKeyID = &trimmed
		}
	}
	return route, nil
}

func (h *RoutingHandler) reloadGroup(ctx context.Context, id string) {
	_ = h.manager.ReloadRoutingGroup(ctx, id)
}

func (h *RoutingHandler) reloadRoute(ctx context.Context, id string) {
	_ = h.manager.ReloadRoute(ctx, id)
}

func sendRoutingStoreError(ctx *fasthttp.RequestCtx, resource string, err error) {
	switch {
	case errors.Is(err, configstore.ErrNotFound):
		SendError(ctx, fasthttp.StatusNotFound, strings.Title(resource)+" not found")
	case IsUniqueConstraintError(err):
		SendError(ctx, fasthttp.StatusConflict, strings.Title(resource)+" name or model name already exists")
	default:
		SendError(ctx, fasthttp.StatusInternalServerError, "Failed to persist "+resource+": "+err.Error())
	}
}

func boolValue(value *bool, fallback bool) bool {
	if value == nil {
		return fallback
	}
	return *value
}

// trimmedNonEmpty drops blank entries and duplicates from an input list, so an
// empty selection is stored as NULL rather than as a stray empty string.
func trimmedNonEmpty(values []string) []string {
	out := make([]string, 0, len(values))
	seen := make(map[string]struct{}, len(values))
	for _, value := range values {
		trimmed := strings.TrimSpace(value)
		if trimmed == "" {
			continue
		}
		if _, duplicate := seen[trimmed]; duplicate {
			continue
		}
		seen[trimmed] = struct{}{}
		out = append(out, trimmed)
	}
	if len(out) == 0 {
		return nil
	}
	return out
}
