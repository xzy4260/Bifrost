package configstore

import (
	"context"
	"errors"
	"strconv"

	"github.com/maximhq/bifrost/framework/configstore/tables"
	"gorm.io/gorm"
)

// -----------------------------------------------------------------------------
// Routing groups
// -----------------------------------------------------------------------------

// GetRoutingGroups returns every routing group with its members eagerly loaded,
// ordered by name.
func (s *RDBConfigStore) GetRoutingGroups(ctx context.Context) ([]tables.TableRoutingGroup, error) {
	var groups []tables.TableRoutingGroup
	if err := s.DB().WithContext(ctx).
		Preload("Members", func(db *gorm.DB) *gorm.DB {
			return db.Order("position ASC, provider ASC, model ASC")
		}).
		Order("name ASC").
		Find(&groups).Error; err != nil {
		return nil, s.parseGormError(err)
	}
	return groups, nil
}

// GetRoutingGroup returns a single routing group by ID.
func (s *RDBConfigStore) GetRoutingGroup(ctx context.Context, id string) (*tables.TableRoutingGroup, error) {
	var group tables.TableRoutingGroup
	if err := s.DB().WithContext(ctx).
		Preload("Members", func(db *gorm.DB) *gorm.DB {
			return db.Order("position ASC, provider ASC, model ASC")
		}).
		First(&group, "id = ?", id).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, ErrNotFound
		}
		return nil, s.parseGormError(err)
	}
	return &group, nil
}

// CreateRoutingGroup inserts a group together with its members.
func (s *RDBConfigStore) CreateRoutingGroup(ctx context.Context, group *tables.TableRoutingGroup, tx ...*gorm.DB) error {
	txDB := s.DB()
	if len(tx) > 0 && tx[0] != nil {
		txDB = tx[0]
	}
	group.ModelNameKey = tables.NormalizeModelNameKey(group.ModelName)
	members := group.Members
	group.Members = nil
	if err := txDB.WithContext(ctx).Create(group).Error; err != nil {
		return s.parseGormError(err)
	}
	if len(members) > 0 {
		for i := range members {
			members[i].GroupID = group.ID
		}
		if err := txDB.WithContext(ctx).Create(&members).Error; err != nil {
			return s.parseGormError(err)
		}
	}
	group.Members = members
	return nil
}

// UpdateRoutingGroup replaces the group's scalar fields and member list and
// bumps config_version so runtime state (cursors, SWRR, sticky) is rebuilt.
func (s *RDBConfigStore) UpdateRoutingGroup(ctx context.Context, group *tables.TableRoutingGroup, tx ...*gorm.DB) error {
	run := func(txDB *gorm.DB) error {
		var existing tables.TableRoutingGroup
		if err := txDB.WithContext(ctx).First(&existing, "id = ?", group.ID).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return ErrNotFound
			}
			return s.parseGormError(err)
		}
		group.ModelNameKey = tables.NormalizeModelNameKey(group.ModelName)
		group.ConfigVersion = existing.ConfigVersion + 1
		group.CreatedAt = existing.CreatedAt

		members := group.Members
		if err := txDB.WithContext(ctx).
			Model(&tables.TableRoutingGroup{}).
			Where("id = ?", group.ID).
			Updates(map[string]interface{}{
				"name":               group.Name,
				"model_name":         group.ModelName,
				"model_name_key":     group.ModelNameKey,
				"description":        group.Description,
				"strategy":           group.Strategy,
				"sticky_enabled":     group.StickyEnabled,
				"sticky_ttl_seconds": group.StickyTTLSeconds,
				"sticky_header":      group.StickyHeader,
				"sticky_fingerprint": group.StickyFingerprint,
				"enabled":            group.Enabled,
				"config_version":     group.ConfigVersion,
				"model_context":      group.ModelContext,
				"max_output_tokens":  group.MaxOutputTokens,
				"updated_at":         group.UpdatedAt,
			}).Error; err != nil {
			return s.parseGormError(err)
		}
		if err := txDB.WithContext(ctx).
			Where("group_id = ?", group.ID).
			Delete(&tables.TableRoutingGroupMember{}).Error; err != nil {
			return s.parseGormError(err)
		}
		if len(members) > 0 {
			for i := range members {
				members[i].GroupID = group.ID
			}
			if err := txDB.WithContext(ctx).Create(&members).Error; err != nil {
				return s.parseGormError(err)
			}
		}
		group.Members = members
		return nil
	}
	if len(tx) > 0 && tx[0] != nil {
		return run(tx[0])
	}
	return s.DB().WithContext(ctx).Transaction(run)
}

// DeleteRoutingGroup removes a group. Routes referencing the group block the
// delete (ON DELETE RESTRICT semantics enforced here for SQLite compatibility).
func (s *RDBConfigStore) DeleteRoutingGroup(ctx context.Context, id string, tx ...*gorm.DB) error {
	txDB := s.DB()
	if len(tx) > 0 && tx[0] != nil {
		txDB = tx[0]
	}
	var refs int64
	if err := txDB.WithContext(ctx).
		Model(&tables.TableRoute{}).
		Where("target_group_id = ?", id).
		Count(&refs).Error; err != nil {
		return s.parseGormError(err)
	}
	if refs > 0 {
		return &GroupReferencedError{GroupID: id, Routes: refs}
	}
	if err := txDB.WithContext(ctx).
		Where("group_id = ?", id).
		Delete(&tables.TableRoutingGroupMember{}).Error; err != nil {
		return s.parseGormError(err)
	}
	res := txDB.WithContext(ctx).Delete(&tables.TableRoutingGroup{}, "id = ?", id)
	if res.Error != nil {
		return s.parseGormError(res.Error)
	}
	if res.RowsAffected == 0 {
		return ErrNotFound
	}
	return nil
}

// SetRoutingGroupEnabled toggles a group and bumps config_version.
func (s *RDBConfigStore) SetRoutingGroupEnabled(ctx context.Context, id string, enabled bool, tx ...*gorm.DB) error {
	txDB := s.DB()
	if len(tx) > 0 && tx[0] != nil {
		txDB = tx[0]
	}
	res := txDB.WithContext(ctx).
		Model(&tables.TableRoutingGroup{}).
		Where("id = ?", id).
		Updates(map[string]interface{}{
			"enabled":        enabled,
			"config_version": gorm.Expr("config_version + 1"),
		})
	if res.Error != nil {
		return s.parseGormError(res.Error)
	}
	if res.RowsAffected == 0 {
		return ErrNotFound
	}
	return nil
}

// -----------------------------------------------------------------------------
// Routes
// -----------------------------------------------------------------------------

// GetRoutes returns all routes in evaluation order.
func (s *RDBConfigStore) GetRoutes(ctx context.Context) ([]tables.TableRoute, error) {
	var routes []tables.TableRoute
	if err := s.DB().WithContext(ctx).
		Order("priority ASC, position ASC, id ASC").
		Find(&routes).Error; err != nil {
		return nil, s.parseGormError(err)
	}
	return routes, nil
}

// GetRoute returns a single route by ID.
func (s *RDBConfigStore) GetRoute(ctx context.Context, id string) (*tables.TableRoute, error) {
	var route tables.TableRoute
	if err := s.DB().WithContext(ctx).First(&route, "id = ?", id).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return nil, ErrNotFound
		}
		return nil, s.parseGormError(err)
	}
	return &route, nil
}

// CreateRoute inserts a route.
func (s *RDBConfigStore) CreateRoute(ctx context.Context, route *tables.TableRoute, tx ...*gorm.DB) error {
	txDB := s.DB()
	if len(tx) > 0 && tx[0] != nil {
		txDB = tx[0]
	}
	if err := txDB.WithContext(ctx).Create(route).Error; err != nil {
		return s.parseGormError(err)
	}
	return nil
}

// UpdateRoute saves a route.
func (s *RDBConfigStore) UpdateRoute(ctx context.Context, route *tables.TableRoute, tx ...*gorm.DB) error {
	txDB := s.DB()
	if len(tx) > 0 && tx[0] != nil {
		txDB = tx[0]
	}
	var existing tables.TableRoute
	if err := txDB.WithContext(ctx).Select("id", "created_at").First(&existing, "id = ?", route.ID).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return ErrNotFound
		}
		return s.parseGormError(err)
	}
	route.CreatedAt = existing.CreatedAt
	if err := txDB.WithContext(ctx).Save(route).Error; err != nil {
		return s.parseGormError(err)
	}
	return nil
}

// DeleteRoute removes a route.
func (s *RDBConfigStore) DeleteRoute(ctx context.Context, id string, tx ...*gorm.DB) error {
	txDB := s.DB()
	if len(tx) > 0 && tx[0] != nil {
		txDB = tx[0]
	}
	res := txDB.WithContext(ctx).Delete(&tables.TableRoute{}, "id = ?", id)
	if res.Error != nil {
		return s.parseGormError(res.Error)
	}
	if res.RowsAffected == 0 {
		return ErrNotFound
	}
	return nil
}

// GroupReferencedError reports that a routing group cannot be deleted because
// one or more routes still target it.
type GroupReferencedError struct {
	GroupID string
	Routes  int64
}

func (e *GroupReferencedError) Error() string {
	return "routing group is referenced by " + strconv.FormatInt(e.Routes, 10) + " route(s)"
}
