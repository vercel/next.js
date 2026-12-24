package main

import (
	"strings"
	"testing"
	"time"
)

func TestRequiresEveryFlag(t *testing.T) {
	full := []string{"--listen", ":0", "--upstream", "127.0.0.1:1", "--idle-timeout-ms", "65000", "--header-timeout-ms", "60000", "--request-timeout-ms", "300000", "--upstream-idle-ms", "4000", "--max-header-bytes", "16384"}
	cfg, err := parseConfig(full)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.idleTimeout != 65*time.Second || cfg.headerTimeout != 60*time.Second || cfg.requestTimeout != 300*time.Second || cfg.upstreamIdle != 4*time.Second {
		t.Errorf("parsed %+v", cfg)
	}
	for i := 0; i < len(full); i += 2 {
		without := append(append([]string{}, full[:i]...), full[i+2:]...)
		_, err := parseConfig(without)
		if err == nil || !strings.Contains(err.Error(), full[i]) {
			t.Errorf("without %s: err = %v, want it named", full[i], err)
		}
	}
}

// Go reads 0 differently from Node for the client idle timeout and the pool
// idle time, so those are refused; 0 header and request timeouts mean no
// limit, as in Node.
func TestRejectsTimeoutsGoWouldReadDifferently(t *testing.T) {
	base := map[string]string{"--listen": ":0", "--upstream": "127.0.0.1:1", "--idle-timeout-ms": "65000", "--header-timeout-ms": "60000", "--request-timeout-ms": "300000", "--upstream-idle-ms": "4000", "--max-header-bytes": "16384"}
	args := func(name, value string) []string {
		var out []string
		for k, v := range base {
			if k == name {
				v = value
			}
			out = append(out, k, v)
		}
		return out
	}
	for _, c := range []struct {
		name, value string
		ok          bool
	}{
		{"--max-header-bytes", "4096", false},
		{"--max-header-bytes", "0", false},
		{"--max-header-bytes", "8192", true},
		{"--idle-timeout-ms", "0", false},
		{"--upstream-idle-ms", "0", false},
		{"--header-timeout-ms", "-1", false},
		{"--request-timeout-ms", "-1", false},
		{"--header-timeout-ms", "0", true},
		{"--request-timeout-ms", "0", true},
	} {
		_, err := parseConfig(args(c.name, c.value))
		if (err == nil) != c.ok {
			t.Errorf("%s %s: err = %v, want ok=%v", c.name, c.value, err, c.ok)
		}
	}
}

func TestLimitsThreadsUnlessGOMAXPROCSIsSet(t *testing.T) {
	cases := []struct {
		env     string
		current int
		want    int
	}{
		{env: "", current: 16, want: 4},
		{env: "", current: 8, want: 4},
		{env: "", current: 4, want: 4},
		{env: "", current: 2, want: 2},
		{env: "", current: 1, want: 1},
		{env: "8", current: 8, want: 8},
		{env: "2", current: 2, want: 2},
		{env: "1", current: 1, want: 1},
		// Go ignores values that aren't a positive number, so Switchyard's
		// limit still applies.
		{env: "08", current: 8, want: 8},
		{env: "0", current: 16, want: 4},
		{env: "many", current: 16, want: 4},
		{env: "+8", current: 16, want: 4},
		{env: "-8", current: 16, want: 4},
		{env: " 8", current: 16, want: 4},
		{env: "2147483648", current: 16, want: 4}, // above 32 bits
	}
	for _, c := range cases {
		if got := threadsToUse(c.env, c.current); got != c.want {
			t.Errorf("threadsToUse(%q, %d) = %d, want %d", c.env, c.current, got, c.want)
		}
	}
}
