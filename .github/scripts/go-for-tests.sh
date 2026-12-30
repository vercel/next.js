#!/bin/sh
# Turbopack clears the parent environment before invoking Go. Set the limit
# here so each concurrent fixture does not size its build for the whole runner.
export GOMAXPROCS=4
exec go "$@"
