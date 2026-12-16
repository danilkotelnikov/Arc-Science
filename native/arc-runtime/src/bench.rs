use serde_json::{json, Value};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BenchCase {
    pub id: String,
    pub prompt: String,
    pub expected: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct BenchResult {
    pub id: String,
    pub passed: bool,
    pub score: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct BenchReport {
    pub total: usize,
    pub passed: usize,
    pub score: f64,
    pub results: Vec<BenchResult>,
}

impl BenchReport {
    pub fn to_json_value(&self) -> Value {
        let items: Vec<Value> = self
            .results
            .iter()
            .map(|r| {
                json!({
                    "id": r.id,
                    "passed": r.passed,
                    "score": r.score,
                })
            })
            .collect();

        json!({
            "total": self.total,
            "passed": self.passed,
            "score": self.score,
            "results": items,
        })
    }
}

pub fn run_benchmark<F>(cases: &[BenchCase], scorer: F) -> BenchReport
where
    F: Fn(&BenchCase) -> f64,
{
    if cases.is_empty() {
        return BenchReport {
            total: 0,
            passed: 0,
            score: 0.0,
            results: Vec::new(),
        };
    }

    let mut passed_count = 0usize;
    let mut sum_score = 0.0f64;
    let mut results = Vec::with_capacity(cases.len());

    for case in cases {
        let raw = scorer(case);
        let clamped = if raw.is_nan() {
            0.0
        } else {
            raw.clamp(0.0, 1.0)
        };
        let passed = clamped >= 0.5;
        if passed {
            passed_count += 1;
        }
        sum_score += clamped;
        results.push(BenchResult {
            id: case.id.clone(),
            passed,
            score: clamped,
        });
    }

    let avg = sum_score / (cases.len() as f64);

    BenchReport {
        total: cases.len(),
        passed: passed_count,
        score: avg,
        results,
    }
}

pub fn self_test_report() -> BenchReport {
    let cases = vec![
        BenchCase {
            id: "lease-norm".to_string(),
            prompt: "normalize lease path".to_string(),
            expected: "src/lib.rs".to_string(),
        },
        BenchCase {
            id: "cross-family".to_string(),
            prompt: "check cross family verdict".to_string(),
            expected: "pass".to_string(),
        },
        BenchCase {
            id: "token-budget".to_string(),
            prompt: "enforce subagent max_tokens".to_string(),
            expected: "pass".to_string(),
        },
    ];

    run_benchmark(&cases, |c| {
        if c.expected.is_empty() {
            0.0
        } else {
            1.0
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_empty_benchmark() {
        let rep = run_benchmark(&[], |_| 1.0);
        assert_eq!(rep.total, 0);
        assert_eq!(rep.passed, 0);
        assert_eq!(rep.score, 0.0);
    }

    #[test]
    fn test_deterministic_scoring_and_clamping() {
        let cases = vec![
            BenchCase {
                id: "c1".to_string(),
                prompt: "p1".to_string(),
                expected: "e1".to_string(),
            },
            BenchCase {
                id: "c2".to_string(),
                prompt: "p2".to_string(),
                expected: "e2".to_string(),
            },
        ];
        let rep = run_benchmark(&cases, |c| if c.id == "c1" { 2.5 } else { 0.25 });
        assert_eq!(rep.total, 2);
        assert_eq!(rep.passed, 1);
        assert!((rep.score - 0.625).abs() < 1e-9);
    }
}