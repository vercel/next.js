---
"@next-community/adapter-vercel": patch
---

Fix compile-mode packaging for static metadata files such as `app/favicon.ico` by treating a source lookup through a non-directory as a missing source.
