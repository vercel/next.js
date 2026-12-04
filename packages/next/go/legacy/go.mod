module next/go

go 1.21

require nextjs.org/go v0.0.0

// For tests run directly in the SDK. Applications add their own replacement.
replace nextjs.org/go => ..
