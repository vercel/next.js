// Package contracts reads the messages Node sends to Switchyard.
package contracts

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
)

// ReadTable reads the route table. A table of another version is an error
// whatever its fields are, because a field this binary doesn't know can change
// what the others mean.
func ReadTable(data []byte) (*Table, error) {
	var head struct {
		Contract struct {
			Version any `json:"version"`
		} `json:"contract"`
	}
	if err := json.Unmarshal(data, &head); err != nil {
		return nil, err
	}
	if head.Contract.Version != TableVersion {
		return nil, fmt.Errorf("this Switchyard binary and Next.js are from different builds (table version %.12v, want %.12s)", head.Contract.Version, TableVersion)
	}
	var t Table
	if err := json.Unmarshal(data, &t); err != nil {
		return nil, err
	}
	if err := t.check(); err != nil {
		return nil, err
	}
	return &t, nil
}

// check covers what the generated types can't say.
func (t *Table) check() error {
	if t.Reason != "" {
		return nil
	}
	if t.MaxHeaderBytes <= 0 {
		return errors.New("maxHeaderBytes must be positive")
	}
	for path, route := range t.GoExact {
		if route == "" {
			return fmt.Errorf("empty route id for %q", path)
		}
	}
	for i, route := range t.Dynamic {
		for j, segment := range route.Path {
			if segment.Rest != nil && j != len(route.Path)-1 {
				return fmt.Errorf("dynamic route %d: rest must be last", i)
			}
		}
	}
	return nil
}

// Segment is one segment of a route pattern: "docs" is a literal, {"param":
// "id"} one segment, {"rest": "path", "min": 1} the remaining segments.
type Segment struct {
	Literal string
	Param   *string
	Rest    *string
	Min     *int
}

func (s *Segment) UnmarshalJSON(data []byte) error {
	if data[0] == '"' {
		if err := json.Unmarshal(data, &s.Literal); err != nil {
			return err
		}
		if s.Literal == "" {
			return errors.New("empty literal segment")
		}
		return nil
	}
	// The version doesn't cover this form, so a field it doesn't have is an
	// error here: matching without it would accept paths Node doesn't.
	type fields Segment
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode((*fields)(s)); err != nil {
		return err
	}
	param := s.Param != nil && s.Rest == nil && s.Min == nil
	rest := s.Param == nil && s.Rest != nil && s.Min != nil && (*s.Min == 0 || *s.Min == 1)
	if !param && !rest {
		return fmt.Errorf("unsupported segment %s", data)
	}
	return nil
}
