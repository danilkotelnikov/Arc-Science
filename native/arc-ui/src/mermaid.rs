use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Node {
    pub id: String,
    pub label: String,
    pub layer: usize,
    pub row: usize,
    pub x: i32,
    pub y: i32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Edge {
    pub from: String,
    pub to: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Layout {
    pub nodes: Vec<Node>,
    pub edges: Vec<Edge>,
    pub width: i32,
    pub height: i32,
}

pub fn escape_xml(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            other => out.push(other),
        }
    }
    out
}

fn is_valid_id(s: &str) -> bool {
    !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn parse_node_token(raw: &str) -> Result<(String, Option<String>), String> {
    let token = raw.trim();
    if token.is_empty() {
        return Err("empty node token".to_string());
    }
    if let Some(open_idx) = token.find('[') {
        if !token.ends_with(']') {
            return Err(format!("unclosed label bracket in token: {}", token));
        }
        let id = token[..open_idx].trim();
        if !is_valid_id(id) {
            return Err(format!("invalid node id: {}", id));
        }
        let label = token[open_idx + 1..token.len() - 1].trim();
        if label.is_empty() {
            return Err(format!("empty node label for id: {}", id));
        }
        if label.contains('[') || label.contains(']') {
            return Err(format!("invalid nested bracket in label for id: {}", id));
        }
        Ok((id.to_string(), Some(label.to_string())))
    } else {
        if token.contains(']') {
            return Err(format!("unexpected closing bracket in token: {}", token));
        }
        if !is_valid_id(token) {
            return Err(format!("invalid node id: {}", token));
        }
        Ok((token.to_string(), None))
    }
}

pub fn layout(input: &str) -> Result<Layout, String> {
    let mut node_order: Vec<String> = Vec::new();
    let mut node_labels: HashMap<String, String> = HashMap::new();
    let mut edges: Vec<Edge> = Vec::new();

    for (line_idx, raw_line) in input.lines().enumerate() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with("flowchart") || line.starts_with("graph ") {
            continue;
        }

        let parts: Vec<&str> = line.split("-->").collect();
        if parts.len() == 1 {
            let (id, opt_label) = parse_node_token(parts[0])
                .map_err(|err| format!("line {}: {}", line_idx + 1, err))?;
            if !node_labels.contains_key(&id) {
                node_order.push(id.clone());
                node_labels.insert(id.clone(), opt_label.clone().unwrap_or_else(|| id.clone()));
            } else if let Some(label) = opt_label {
                node_labels.insert(id, label);
            }
            continue;
        }

        if parts.len() < 2 {
            return Err(format!("line {}: invalid edge syntax: {}", line_idx + 1, line));
        }

        let mut parsed_chain: Vec<(String, Option<String>)> = Vec::with_capacity(parts.len());
        for part in parts {
            let parsed = parse_node_token(part)
                .map_err(|err| format!("line {}: {}", line_idx + 1, err))?;
            parsed_chain.push(parsed);
        }

        for i in 0..parsed_chain.len() {
            let (ref id, ref opt_label) = parsed_chain[i];
            if !node_labels.contains_key(id) {
                node_order.push(id.clone());
                node_labels.insert(
                    id.clone(),
                    opt_label.clone().unwrap_or_else(|| id.clone()),
                );
            } else if let Some(label) = opt_label {
                node_labels.insert(id.clone(), label.clone());
            }
        }

        for pair in parsed_chain.windows(2) {
            edges.push(Edge {
                from: pair[0].0.clone(),
                to: pair[1].0.clone(),
            });
        }
    }

    let n = node_order.len();
    if n == 0 {
        return Ok(Layout {
            nodes: Vec::new(),
            edges,
            width: 220,
            height: 120,
        });
    }

    let mut id_to_idx: HashMap<String, usize> = HashMap::with_capacity(n);
    for (idx, id) in node_order.iter().enumerate() {
        id_to_idx.insert(id.clone(), idx);
    }

    let mut adj: Vec<Vec<usize>> = vec![Vec::new(); n];
    let mut in_degree: Vec<usize> = vec![0; n];
    for edge in &edges {
        if let (Some(&u), Some(&v)) = (id_to_idx.get(&edge.from), id_to_idx.get(&edge.to)) {
            adj[u].push(v);
            in_degree[v] += 1;
        }
    }

    let mut layers: Vec<usize> = vec![0; n];
    let mut queue: Vec<usize> = (0..n).filter(|&i| in_degree[i] == 0).collect();
    let mut visited_count = 0usize;
    let mut head = 0usize;

    while head < queue.len() {
        let u = queue[head];
        head += 1;
        visited_count += 1;
        let next_layer = layers[u] + 1;
        for &v in &adj[u] {
            if next_layer > layers[v] {
                layers[v] = next_layer;
            }
            in_degree[v] -= 1;
            if in_degree[v] == 0 {
                queue.push(v);
            }
        }
    }

    // Fallback by first-seen index if the graph contains a cycle.
    if visited_count < n {
        for (idx, layer) in layers.iter_mut().enumerate() {
            *layer = idx;
        }
    }

    let mut layer_counts: HashMap<usize, usize> = HashMap::new();
    let mut built_nodes: Vec<Node> = Vec::with_capacity(n);
    let mut node_lookup: HashMap<String, Node> = HashMap::with_capacity(n);
    let mut max_x = 180;
    let mut max_y = 84;

    for (idx, id) in node_order.iter().enumerate() {
        let layer = layers[idx];
        let row = {
            let count = layer_counts.entry(layer).or_insert(0);
            let r = *count;
            *count += 1;
            r
        };
        let x = (layer as i32) * 220 + 40;
        let y = (row as i32) * 90 + 40;
        if x + 140 > max_x {
            max_x = x + 140;
        }
        if y + 44 > max_y {
            max_y = y + 44;
        }
        let label = node_labels.get(id).cloned().unwrap_or_else(|| id.clone());
        let node = Node {
            id: id.clone(),
            label,
            layer,
            row,
            x,
            y,
        };
        node_lookup.insert(id.clone(), node.clone());
        built_nodes.push(node);
    }

    let mut seen_edges: HashSet<(String, String)> = HashSet::new();
    let deduped_edges: Vec<Edge> = edges
        .into_iter()
        .filter(|e| seen_edges.insert((e.from.clone(), e.to.clone())))
        .filter(|e| node_lookup.contains_key(&e.from) && node_lookup.contains_key(&e.to))
        .collect();

    Ok(Layout {
        nodes: built_nodes,
        edges: deduped_edges,
        width: max_x + 40,
        height: max_y + 40,
    })
}

pub fn render_svg(input: &str) -> Result<String, String> {
    let plan = layout(input)?;
    let mut node_map: HashMap<&str, &Node> = HashMap::with_capacity(plan.nodes.len());
    for n in &plan.nodes {
        node_map.insert(n.id.as_str(), n);
    }

    let mut svg = String::new();
    svg.push_str(&format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 {w} {h}\" width=\"{w}\" height=\"{h}\" role=\"img\" aria-label=\"Mermaid Flowchart\">",
        w = plan.width,
        h = plan.height
    ));
    svg.push_str("<defs><marker id=\"arrow\" viewBox=\"0 0 10 10\" refX=\"9\" refY=\"5\" markerWidth=\"7\" markerHeight=\"7\" orient=\"auto-start-reverse\"><path d=\"M 0 1 L 10 5 L 0 9 z\" fill=\"#54453c\"/></marker></defs>");

    for edge in &plan.edges {
        if let (Some(src), Some(dst)) = (node_map.get(edge.from.as_str()), node_map.get(edge.to.as_str())) {
            let x1 = src.x + 140;
            let y1 = src.y + 22;
            let x2 = dst.x;
            let y2 = dst.y + 22;
            svg.push_str(&format!(
                "<line x1=\"{x1}\" y1=\"{y1}\" x2=\"{x2}\" y2=\"{y2}\" stroke=\"#54453c\" stroke-width=\"2\" marker-end=\"url(#arrow)\"/>"
            ));
        }
    }

    for node in &plan.nodes {
        let escaped_label = escape_xml(&node.label);
        let cx = node.x + 70;
        let cy = node.y + 22;
        svg.push_str(&format!(
            "<g data-node=\"{id}\"><rect x=\"{x}\" y=\"{y}\" width=\"140\" height=\"44\" rx=\"8\" ry=\"8\" fill=\"#faf9f6\" stroke=\"#54453c\" stroke-width=\"1.75\"/><text x=\"{cx}\" y=\"{cy}\" dominant-baseline=\"middle\" text-anchor=\"middle\" fill=\"#26231f\" font-family=\"Geist, ui-sans-serif, system-ui, sans-serif\" font-size=\"13\">{label}</text></g>",
            id = escape_xml(&node.id),
            x = node.x,
            y = node.y,
            cx = cx,
            cy = cy,
            label = escaped_label
        ));
    }

    svg.push_str("</svg>");
    Ok(svg)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deterministic_output_for_same_input() {
        let src = "A[Start] --> B[Check]\nB --> C[Done]";
        let svg_a = render_svg(src).expect("first render should succeed");
        let svg_b = render_svg(src).expect("second render should succeed");
        assert_eq!(svg_a, svg_b);
    }

    #[test]
    fn escapes_xml_special_characters_in_labels() {
        let src = "A[Tom & Jerry <1> \"quote\" 'apos'] --> B[Ok]";
        let svg = render_svg(src).expect("svg should render");
        assert!(svg.contains("Tom &amp; Jerry &lt;1&gt; &quot;quote&quot; &apos;apos&apos;"));
        assert!(!svg.contains("Tom & Jerry <1>"));
    }

    #[test]
    fn assigns_chain_layers_0_1_2() {
        let src = "A[Start] --> B[Step]\nB --> C[End]";
        let plan = layout(src).expect("layout should succeed");
        assert_eq!(plan.nodes.len(), 3);
        assert_eq!(plan.nodes[0].layer, 0);
        assert_eq!(plan.nodes[0].x, 40);
        assert_eq!(plan.nodes[1].layer, 1);
        assert_eq!(plan.nodes[1].x, 260);
        assert_eq!(plan.nodes[2].layer, 2);
        assert_eq!(plan.nodes[2].x, 480);
    }

    #[test]
    fn returns_error_on_unknown_syntax() {
        let err = render_svg("A[Bad] ==> B[Invalid]").unwrap_err();
        assert!(!err.is_empty());
    }

    #[test]
    fn avoids_blue_and_violet_colors() {
        let svg = render_svg("A[Start] --> B[Check]").expect("svg should render");
        let lower = svg.to_lowercase();
        assert!(!lower.contains("#2d6cdf"));
        assert!(!lower.contains("#0000ff"));
        assert!(!lower.contains("blue"));
        assert!(!lower.contains("violet"));
        assert!(lower.contains("#54453c"));
        assert!(lower.contains("#26231f"));
        assert!(lower.contains("#faf9f6"));
    }
}