use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::PathBuf,
    process::Command,
};

use next_custom_transforms::transforms::workflows::{StepTransform, TransformMode};
use swc_core::{
    common::errors::HANDLER,
    ecma::{
        ast::{EsVersion, Program},
        parser::{Syntax, parse_file_as_module},
        transforms::testing::{FixtureTestConfig, Tester, test_fixture},
        visit::{VisitMutWith, visit_mut_pass},
    },
};

fn syntax_for(input: &PathBuf) -> Syntax {
    match input.extension().and_then(|e| e.to_str()) {
        Some("ts") | Some("tsx") => Syntax::Typescript(Default::default()),
        _ => Default::default(),
    }
}

#[testing::fixture("tests/workflows/fixture/**/input.js")]
#[testing::fixture("tests/workflows/fixture/**/input.ts")]
fn step_mode(input: PathBuf) {
    let step_output = input.parent().unwrap().join("output-step.js");
    test_fixture(
        syntax_for(&input),
        &|_| {
            visit_mut_pass(StepTransform::new(
                TransformMode::Step,
                input.file_name().unwrap().to_string_lossy().to_string(),
                None,
            ))
        },
        &input,
        &step_output,
        FixtureTestConfig {
            module: Some(true),
            ..Default::default()
        },
    );
}

#[testing::fixture("tests/workflows/fixture/**/input.js")]
#[testing::fixture("tests/workflows/fixture/**/input.ts")]
fn workflow_mode(input: PathBuf) {
    let workflow_output = input.parent().unwrap().join("output-workflow.js");
    test_fixture(
        syntax_for(&input),
        &|_| {
            visit_mut_pass(StepTransform::new(
                TransformMode::Workflow,
                input.file_name().unwrap().to_string_lossy().to_string(),
                None,
            ))
        },
        &input,
        &workflow_output,
        FixtureTestConfig {
            module: Some(true),
            ..Default::default()
        },
    );
}

#[testing::fixture("tests/workflows/errors/**/input.js")]
fn errors_step_mode(input: PathBuf) {
    let output = input.parent().unwrap().join("output-step.js");
    if !output.exists() {
        return;
    }
    test_fixture(
        Default::default(),
        &|_| {
            visit_mut_pass(StepTransform::new(
                TransformMode::Step,
                input.file_name().unwrap().to_string_lossy().to_string(),
                None,
            ))
        },
        &input,
        &output,
        FixtureTestConfig {
            allow_error: true,
            module: Some(true),
            ..Default::default()
        },
    );
}

#[testing::fixture("tests/workflows/errors/**/input.js")]
fn errors_workflow_mode(input: PathBuf) {
    let output = input.parent().unwrap().join("output-workflow.js");
    if !output.exists() {
        return;
    }
    test_fixture(
        Default::default(),
        &|_| {
            visit_mut_pass(StepTransform::new(
                TransformMode::Workflow,
                input.file_name().unwrap().to_string_lossy().to_string(),
                None,
            ))
        },
        &input,
        &output,
        FixtureTestConfig {
            allow_error: true,
            module: Some(true),
            ..Default::default()
        },
    );
}

// --- Step ID consistency invariants (ported from swc-plugin-workflow) ---

const LOOKUP: &str = "WORKFLOW_USE_STEP\")](\"";

fn step_id_literals(code: &str) -> BTreeSet<String> {
    code.lines()
        .filter(|line| !line.starts_with("/**__internal_workflows"))
        .flat_map(|line| line.split('"').skip(1).step_by(2))
        .filter(|literal| literal.starts_with("step//"))
        .map(str::to_string)
        .collect()
}

fn lookups(code: &str) -> BTreeSet<String> {
    code.match_indices(LOOKUP)
        .filter_map(|(at, _)| {
            let rest = &code[at + LOOKUP.len()..];
            rest.split('"').next().map(str::to_string)
        })
        .filter(|id| id.starts_with("step//"))
        .collect()
}

#[testing::fixture("tests/workflows/fixture/**/input.js")]
#[testing::fixture("tests/workflows/fixture/**/input.ts")]
fn workflow_lookups_are_registered(input: PathBuf) {
    let dir = input.parent().unwrap();
    let step = fs::read_to_string(dir.join("output-step.js")).unwrap();
    let workflow = fs::read_to_string(dir.join("output-workflow.js")).unwrap();

    let registered = step_id_literals(&step);
    let unregistered: Vec<_> = lookups(&workflow)
        .into_iter()
        .filter(|id| !registered.contains(id))
        .collect();
    assert!(
        unregistered.is_empty(),
        "{}: workflow mode looks up step IDs that step mode never registers: {:?}",
        dir.display(),
        unregistered
    );
}

fn step_name_assignments(input: &PathBuf, mode: TransformMode) -> BTreeMap<(u32, u32), String> {
    testing::run_test(false, |cm, handler| {
        let fm = cm.load_file(input).unwrap();
        let syntax = syntax_for(input);
        let module =
            parse_file_as_module(&fm, syntax, EsVersion::latest(), None, &mut vec![]).unwrap();
        let mut program = Program::Module(module);
        let mut transform = StepTransform::new(
            mode,
            input.file_name().unwrap().to_string_lossy().to_string(),
            None,
        );
        HANDLER.set(handler, || program.visit_mut_with(&mut transform));
        Ok(transform
            .step_name_assignments()
            .iter()
            .map(|(lo, hi, name)| ((*lo, *hi), name.clone()))
            .collect())
    })
    .unwrap()
}

#[testing::fixture("tests/workflows/fixture/**/input.js")]
#[testing::fixture("tests/workflows/fixture/**/input.ts")]
fn modes_assign_same_step_names(input: PathBuf) {
    let step = step_name_assignments(&input, TransformMode::Step);
    let workflow = step_name_assignments(&input, TransformMode::Workflow);
    let mismatched: Vec<_> = workflow
        .iter()
        .filter(|(span, name)| step.get(*span) != Some(*name))
        .map(|(span, name)| (span, name, step.get(span)))
        .collect();
    assert!(
        mismatched.is_empty(),
        "{}: workflow mode names differ from step mode's for the same source spans: {:?}",
        input.display(),
        mismatched
    );
}

// --- Class-name runtime preservation tests ---

fn assert_class_names(mode: TransformMode) {
    for members in [
        r#"async run() { 'use step'; return 42; }"#,
        r#"
        static [Symbol.for('workflow-serialize')](instance) { return {}; }
        static [Symbol.for('workflow-deserialize')](data) { return new this(); }
        "#,
    ] {
        let source = r#"
            import assert from 'node:assert/strict';

            globalThis[Symbol.for('WORKFLOW_USE_STEP')] = () => function proxy() {};

            var C = class { static initialName = this.name; __MEMBERS__ };
            let LetClass = class { __MEMBERS__ };
            const ConstClass = class { __MEMBERS__ };
            var Alpha = class { __MEMBERS__ }, Beta = class { __MEMBERS__ };
            var Parenthesized = (class { __MEMBERS__ });
            let Assigned;
            Assigned = class { __MEMBERS__ };
            var Explicit = class InternalName { __MEMBERS__ };
            const objects = {
                Key: class { __MEMBERS__ },
                'key-with-dashes': class { __MEMBERS__ },
            };
            const array = [class { __MEMBERS__ }];
            const conditional = true ? class { __MEMBERS__ } : null;
            function capture(value) { return value; }
            const argument = capture(class { __MEMBERS__ });

            const classes = [
                [C, 'C'],
                [LetClass, 'LetClass'],
                [ConstClass, 'ConstClass'],
                [Alpha, 'Alpha'],
                [Beta, 'Beta'],
                [Parenthesized, 'Parenthesized'],
                [Assigned, 'Assigned'],
                [Explicit, 'InternalName'],
                [objects.Key, 'Key'],
                [objects['key-with-dashes'], 'key-with-dashes'],
                [array[0], ''],
                [conditional, ''],
                [argument, ''],
            ];
            assert.equal(C.initialName, 'C');
            for (const [cls, name] of classes) {
                assert.equal(cls.name, name);
                assert.deepEqual(Object.getOwnPropertyDescriptor(cls, 'name'), {
                    value: name,
                    writable: false,
                    enumerable: false,
                    configurable: true,
                });
            }
        "#
        .replace("__MEMBERS__", members);

        let code = Tester::run(|tester| {
            let program = tester.apply_transform(
                visit_mut_pass(StepTransform::new(mode.clone(), "input.js".into(), None)),
                "input.js",
                Default::default(),
                Some(true),
                &source,
            )?;
            Ok(tester.print(&program, &tester.comments.clone()))
        });

        let registered = format!(
            r#"{code}
            const registry = globalThis[Symbol.for('workflow-class-registry')];
            for (const [cls] of classes) {{
                assert.equal(typeof cls.classId, 'string');
                assert.equal(registry.get(cls.classId), cls);
            }}
            "#
        );
        for (label, code) in [("original", &source), ("transformed", &registered)] {
            let output = Command::new("node")
                .args(["--input-type=module", "--eval", code])
                .output()
                .expect("Node.js is required for class-name runtime tests");
            assert!(
                output.status.success(),
                "{label} {mode:?}: {}\n{code}",
                String::from_utf8_lossy(&output.stderr)
            );
        }
    }
}

#[test]
fn inferred_class_names_step_mode() {
    assert_class_names(TransformMode::Step);
}

#[test]
fn inferred_class_names_workflow_mode() {
    assert_class_names(TransformMode::Workflow);
}
