package run.shepherd.android.plan

import run.shepherd.android.api.models.FileTreeEntry

/** The paths of a plan as a tree, one row per folder and file (`VisualFileTree.swift`). */
object FileTree {
    data class Row(
        val path: String,
        val name: String,
        /** How many folders it is in. */
        val depth: Int,
        /** Null for a folder that only holds others. */
        val entry: FileTreeEntry? = null,
    )

    fun rows(entries: List<FileTreeEntry>): List<Row> {
        val nodes = mutableMapOf<String, Row>()
        val children = mutableMapOf<String, MutableList<String>>()
        for (entry in entries) {
            val names = entry.path.split('/').filter { it.isNotEmpty() }
            var parent = ""
            names.forEachIndexed { depth, name ->
                val path = if (parent.isEmpty()) name else "$parent/$name"
                val node =
                    nodes[path] ?: Row(path, name, depth).also { children.getOrPut(parent, ::mutableListOf) += path }
                nodes[path] = if (depth == names.lastIndex) node.copy(entry = entry) else node
                parent = path
            }
        }
        // Not recursive: an agent can write a path of any depth.
        val pending = ArrayDeque(children[""].orEmpty())
        return buildList {
            while (true) {
                val path = pending.removeFirstOrNull() ?: break
                add(nodes.getValue(path))
                pending.addAll(0, children[path].orEmpty())
            }
        }
    }
}
