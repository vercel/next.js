(module
  (import "./effect.js" "markStarted" (func $markStarted))
  (func $start
    (call $markStarted))
  (start $start)
)
