Verifies that when the app is a member of a pnpm workspace, the
`@types/react` / `@types/react-dom` overrides are written to the workspace
root `pnpm-workspace.yaml` instead of creating `apps/web/pnpm-workspace.yaml`.
A `pnpm-workspace.yaml` in the app would make it its own workspace root, so
`pnpm install` would fail to resolve `pnpm-workspace-member-ui@workspace:*`.

`pnpm test:upgrade-fixture` only shows the diff of the directory it runs in,
so run the steps by hand to see the root file too. From
`packages/next-codemod`, with pnpm v11+ on PATH:

```sh
git add -A bin/__testfixtures__/pnpm-workspace-member
(cd bin/__testfixtures__/pnpm-workspace-member && pnpm install)
(cd bin/__testfixtures__/pnpm-workspace-member/apps/web && node ../../../../next-codemod.js upgrade latest --yes --skip-adoption --package-manager pnpm)
git --no-pager diff bin/__testfixtures__/pnpm-workspace-member
git restore bin/__testfixtures__/pnpm-workspace-member
git reset HEAD -- bin/__testfixtures__/pnpm-workspace-member
```

`apps/web/pnpm-workspace.yaml` must not exist afterwards.

```diff
diff --git a/packages/next-codemod/bin/__testfixtures__/pnpm-workspace-member/apps/web/package.json b/packages/next-codemod/bin/__testfixtures__/pnpm-workspace-member/apps/web/package.json
index 681f6aa4765..17f87c19b3f 100644
--- a/packages/next-codemod/bin/__testfixtures__/pnpm-workspace-member/apps/web/package.json
+++ b/packages/next-codemod/bin/__testfixtures__/pnpm-workspace-member/apps/web/package.json
@@ -5,11 +5,11 @@
     "dev": "next dev"
   },
   "dependencies": {
-    "next": "14.3.0-canary.44",
-    "react": "18.2.0",
-    "react-dom": "18.2.0",
-    "@types/react": "^18.2.0",
-    "@types/react-dom": "^18.2.0",
+    "next": "16.4.6",
+    "react": "19.3.1",
+    "react-dom": "19.3.1",
+    "@types/react": "19.3.3",
+    "@types/react-dom": "19.3.0",
     "pnpm-workspace-member-ui": "workspace:*"
   }
 }
diff --git a/packages/next-codemod/bin/__testfixtures__/pnpm-workspace-member/pnpm-workspace.yaml b/packages/next-codemod/bin/__testfixtures__/pnpm-workspace-member/pnpm-workspace.yaml
index d8e8054a9de..466310fd6cb 100644
--- a/packages/next-codemod/bin/__testfixtures__/pnpm-workspace-member/pnpm-workspace.yaml
+++ b/packages/next-codemod/bin/__testfixtures__/pnpm-workspace-member/pnpm-workspace.yaml
@@ -4,3 +4,6 @@ packages:
 allowBuilds:
   sharp: false
   unrs-resolver: false
+overrides:
+  '@types/react': 19.3.3
+  '@types/react-dom': 19.3.0
```
