package services

import "testing"

func TestClientIP(t *testing.T) {
	cases := []struct {
		remote  string
		mapIPv4 bool
		want    string
	}{
		{"127.0.0.1:5000", false, "127.0.0.1"},
		{"127.0.0.1:5000", true, "::ffff:127.0.0.1"},
		{"[::1]:5000", true, "::1"},
		{"[2001:db8::1]:5000", false, "2001:db8::1"},
	}
	for _, c := range cases {
		if got := ClientIP(c.remote, c.mapIPv4); got != c.want {
			t.Errorf("ClientIP(%q, %v) = %q, want %q", c.remote, c.mapIPv4, got, c.want)
		}
	}
}
