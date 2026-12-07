/**
 * 云函数 kbSeeder — 标杆课程官方知识库一键入库
 *
 * 用法：部署后，在开发者工具"云函数测试"中直接调用（参数留空即可），
 * 会把内置的《数据结构》官方核心考点切块、向量化并写入 kb_chunks。
 *
 * 重复调用安全：按 noteId 前缀 official_ds_ 先删后插，可反复执行。
 */

const cloud = require('wx-server-sdk')
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command

// ============ 《数据结构》官方核心考点（可自行扩充） ============
const OFFICIAL_CONTENT = [
  {
    title: '数据结构基本概念',
    content: `数据结构是计算机存储、组织数据的方式。数据结构包括逻辑结构、存储结构和数据的运算三个层面。
逻辑结构分为四类：集合结构、线性结构、树形结构、图形结构。线性结构中元素之间是一对一关系；树形结构是一对多关系；图形结构是多对多关系。
存储结构（物理结构）分为顺序存储和链式存储。顺序存储用一段连续的存储单元存放数据元素，支持随机访问，但插入删除需要移动大量元素；链式存储用指针链接的节点存放元素，插入删除只需修改指针，但不支持随机访问。
算法的五个重要特性：有穷性、确定性、可行性、输入、输出。评价算法的两个核心指标：时间复杂度和空间复杂度。
时间复杂度用大O记号描述，表示问题规模n增长时算法执行时间的数量级。常见时间复杂度从小到大：O(1) < O(logn) < O(n) < O(nlogn) < O(n^2) < O(n^3) < O(2^n) < O(n!)。
分析时间复杂度的规则：只保留最高阶项，且系数化为1。例如语句执行次数为 3n^2 + 5n + 2，时间复杂度为 O(n^2)。
高频考点：给定代码片段分析时间复杂度。单层循环n次为O(n)，嵌套循环各n次为O(n^2)，循环变量每次翻倍为O(logn)。`
  },
  {
    title: '线性表',
    content: `线性表是具有相同特性的数据元素的有限序列，是最基本的线性结构。
顺序表：用一维数组存储，逻辑上相邻的元素物理位置也相邻。按位查找时间复杂度O(1)，按值查找平均O(n)，在第i个位置插入或删除平均需要移动一半元素，时间复杂度O(n)。
顺序表插入算法要点：从最后一个元素开始逐个后移，腾出第i个位置；合法插入位置为1到n+1。删除算法要点：删除后从第i+1个元素开始逐个前移。
单链表：每个节点包含数据域和指针域。带头节点的单链表使插入删除第一个元素与操作其他元素逻辑统一。
单链表按序号查找需要从头遍历，时间复杂度O(n)。在已知节点p后插入新节点s的操作：s->next = p->next; p->next = s，顺序不能颠倒。
头插法建表：新节点插入头节点之后，得到的链表与输入顺序相反；尾插法建表：需要尾指针，链表顺序与输入一致。
双向链表：节点有prior和next两个指针，插入和删除时要注意先连后断，共需修改四个指针。
循环链表：尾节点next指向头节点，判断表空的条件是head->next == head。
高频考点：链表逆置（头插法重新建表）、快慢指针找中点、两个有序链表合并。`
  },
  {
    title: '栈和队列',
    content: `栈是只允许在一端（栈顶）进行插入和删除的线性表，特点是后进先出LIFO。
顺序栈用数组实现，栈满条件为top == MaxSize-1，栈空条件为top == -1。入栈先判满，出栈先判空。
栈的典型应用：函数调用与递归、表达式求值、括号匹配、十进制转其他进制、深度优先搜索。
中缀表达式转后缀表达式规则：操作数直接输出；运算符与栈顶比较优先级，高于栈顶则入栈，不高于则弹出栈顶再比较；括号内优先级独立。后缀表达式求值：遇操作数入栈，遇运算符弹出两个操作数计算后压回。
n个不同元素依次进栈，出栈序列数目为卡特兰数 C(2n,n)/(n+1)。例如3个元素的合法出栈序列共5种。
队列是只允许在一端（队尾）插入、另一端（队头）删除的线性表，特点是先进先出FIFO。
循环队列用取模运算实现存储空间的循环利用：入队 rear = (rear+1) % MaxSize，出队 front = (front+1) % MaxSize。
循环队列判满的两种方法：牺牲一个存储单元，队满条件 (rear+1) % MaxSize == front；增设size变量记录元素个数。
高频考点：进栈出栈序列合法性判断、循环队列中元素个数计算 (rear - front + MaxSize) % MaxSize、用两个栈实现队列。`
  },
  {
    title: '树与二叉树',
    content: `树是n个节点的有限集合，有且仅有一个根节点，其余节点分为若干互不相交的子树。
二叉树是每个节点至多有两棵子树的有序树，子树分为左右，次序不能颠倒。
满二叉树：所有分支节点都有左右子树，且叶子节点都在最下层。完全二叉树：深度为k的二叉树，前k-1层满，第k层节点从左到右连续排列。
二叉树重要性质：第i层最多有2^(i-1)个节点；深度为k的二叉树最多有2^k - 1个节点；叶子节点数n0与度为2的节点数n2满足 n0 = n2 + 1；n个节点的完全二叉树深度为 floor(log2(n)) + 1。
二叉树遍历有先序（根左右）、中序（左根右）、后序（左右根）三种递归方式，以及层序遍历（用队列实现）。
由先序+中序或后序+中序可以唯一确定一棵二叉树；由先序+后序不能唯一确定。
二叉树的存储：顺序存储适合完全二叉树（父子下标关系：i的左孩子2i，右孩子2i+1）；链式存储用二叉链表，节点含data、lchild、rchild。
二叉排序树BST：左子树所有节点值小于根，右子树所有节点值大于根，中序遍历得到递增有序序列。查找平均时间复杂度O(logn)，最坏退化为O(n)。
平衡二叉树AVL：任意节点左右子树高度差不超过1。插入失衡时通过LL、RR、LR、RL四种旋转恢复平衡。
哈夫曼树：带权路径长度WPL最小的二叉树，构造方法每次取权值最小的两棵树合并。哈夫曼编码是前缀编码，可用于数据压缩。
高频考点：根据遍历序列还原二叉树、求WPL、AVL旋转判断、BST删除节点。`
  },
  {
    title: '图',
    content: `图由顶点集V和边集E组成，分为无向图和有向图。无向图边用(v,w)表示，有向图弧用<v,w>表示，方向从v指向w。
图的存储：邻接矩阵用二维数组，适合稠密图，判断两点邻接O(1)，空间O(n^2)；邻接表用链式结构，适合稀疏图，空间O(n+e)，但判断两点是否邻接需遍历。
无向图的边数等于邻接矩阵中1的个数的一半（或邻接表边节点数的一半）；有向图需区分入度和出度。
图的遍历：深度优先搜索DFS类似树的先序遍历，用递归或栈实现；广度优先搜索BFS类似层序遍历，用队列实现。两种遍历时间复杂度：邻接矩阵O(n^2)，邻接表O(n+e)。
最小生成树：Prim算法从顶点出发逐步扩展，适合稠密图，时间复杂度O(n^2)；Kruskal算法按边权从小到大选边不构成环，适合稀疏图，时间复杂度O(eloge)。
最短路径：Dijkstra算法求单源最短路径，不能处理负权边，时间复杂度O(n^2)；Floyd算法求所有顶点对间最短路径，时间复杂度O(n^3)，核心思想是动态规划，允许经过中转点优化路径。
拓扑排序：对有向无环图DAG，每次输出入度为0的顶点并删除其出边。拓扑序列不唯一；若输出顶点数少于总数说明图中存在环。
关键路径：AOE网中从源点到汇点的最长路径，关键活动的最早开始时间等于最迟开始时间。
高频考点：给出图写出DFS/BFS序列、画Prim和Kruskal过程、拓扑排序序列判断、邻接表与邻接矩阵转换。`
  },
  {
    title: '查找',
    content: `查找是在数据集合中寻找满足条件的数据元素。平均查找长度ASL是衡量查找算法效率的主要指标。
顺序查找：对无序表适用，ASL = (n+1)/2，时间复杂度O(n)。
折半查找（二分查找）：仅适用于有序顺序表。查找成功最多比较 floor(log2(n)) + 1 次，时间复杂度O(logn)。判定树是一棵平衡二叉树，ASL约等于 log2(n+1) - 1。
折半查找要点：mid = (low + high) / 2，比较目标与mid元素，缩小一半区间。查找不到时 low > high 结束。
分块查找（索引顺序查找）：块间有序、块内无序，先二分查找定位块，再块内顺序查找。
B树：多路平衡查找树，m阶B树每个节点最多m棵子树，根节点至少2棵，非根非叶节点至少ceil(m/2)棵，所有叶子在同一层。适合外存检索。
B+树：所有关键字出现在叶子层，叶子节点链成有序链表，支持范围查询，是数据库索引的标准结构。
散列表（哈希表）：根据关键码直接映射存储，查找时间复杂度近似O(1)。
常见哈希构造方法：除留余数法 H(key) = key % p（p取不大于表长的最大素数）。
冲突处理：开放定址法（线性探测 di = 1,2,3...；平方探测 di = 1^2, -1^2, 2^2...）、链地址法（同义词链表）、再哈希法。
线性探测容易产生堆积（聚集）现象；链地址法适合经常增删的场景。
装填因子 α = 表中记录数 / 表长，ASL与α有关而与表长无关。
高频考点：构造哈希表并计算等概率下查找成功/失败的ASL、折半查找比较次数、B树插入分裂。`
  },
  {
    title: '排序',
    content: `排序分为内部排序和外部排序。评价排序算法：时间复杂度、空间复杂度、稳定性。
稳定排序指相等元素排序后相对次序不变。稳定的排序：直接插入、冒泡、归并、基数排序。不稳定的排序：简单选择、希尔、快速、堆排序。
插入排序类：直接插入排序，最好情况O(n)（基本有序时效率高），平均和最坏O(n^2)，稳定，适合基本有序或规模小的序列。希尔排序按增量分组插入，不稳定，时间复杂度约O(n^1.3)。
交换排序类：冒泡排序，相邻逆序则交换，每趟把最大元素冒到末尾，最好O(n)（设置交换标志），最坏O(n^2)，稳定。
快速排序：选一个基准元素，一趟划分后左边都不大于它、右边都不小于它，再递归处理两侧。平均O(nlogn)，空间O(logn)（递归栈），最坏O(n^2)（序列基本有序时），不稳定。快排是内部排序中平均性能最优的算法，每一趟结束后至少有一个元素（基准）到达最终位置。
选择排序类：简单选择排序，每趟选最小元素与第i位交换，比较次数固定n(n-1)/2，不稳定。
堆排序：建初始堆O(n)，之后每次将堆顶与末尾交换并向下调整O(logn)，总时间O(nlogn)，空间O(1)，不稳定。大根堆用于升序排序。堆适合Top-K问题：求最小的k个数用大根堆。
归并排序：两两合并有序子序列，时间稳定O(nlogn)，空间O(n)，稳定，n个元素做2路归并需要 ceil(log2(n)) 趟。
基数排序：按位分配收集，时间O(d(n+r))，d为位数，r为基数，稳定，不基于比较。
各排序适用场景：n小用直接插入或简单选择；基本有序用直接插入或冒泡；n大且随机用快排；要求稳定用归并；空间限制用堆排序。
高频考点：写出一趟快排/一趟建堆结果、判断排序稳定性、给场景选择排序算法、各种排序的最好最坏比较次数。`
  }
]

// ============ 切块（与 knowledgeHub 相同参数：400~500 字，重叠 60） ============
function chunkContent(content) {
  const cleaned = String(content || '').replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  const parts = cleaned.split(/\n+/).map(p => p.trim()).filter(Boolean)

  const chunks = []
  let buffer = ''
  parts.forEach(part => {
    if ((buffer + part).length > 450 && buffer) {
      chunks.push(buffer)
      buffer = part
    } else {
      buffer = buffer ? `${buffer}\n${part}` : part
    }
  })
  if (buffer) chunks.push(buffer)

  // 加 60 字重叠
  const overlapped = chunks.map((chunk, i) => {
    if (i === 0) return chunk
    const prev = chunks[i - 1]
    const overlap = prev.slice(Math.max(0, prev.length - 60))
    return overlap + '\n' + chunk
  })

  return overlapped
}

// ============ 与 aiGateway 相同的本地哈希向量降级（256 维，保证检索一致性） ============
function localHashEmbedding(text) {
  const DIM = 256
  const vec = new Array(DIM).fill(0)
  const tokens = String(text || '').toLowerCase().match(/[a-z0-9]+|[\u4e00-\u9fa5]{2}/g) || []
  tokens.forEach(token => {
    let h = 0
    for (let i = 0; i < token.length; i++) {
      h = ((h * 31) + token.charCodeAt(i)) >>> 0
    }
    vec[h % DIM] += 1
  })
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0)) || 1
  return vec.map(v => v / norm)
}

function extractKeywords(text) {
  const stop = new Set(['的', '是', '在', '了', '和', '与', '或', '等', '这', '那', '有', '为'])
  const words = String(text || '').split(/[\s，。！？、；：（）()]+/)
  const count = {}
  words.filter(w => w.length > 1 && !stop.has(w)).forEach(w => { count[w] = (count[w] || 0) + 1 })
  return Object.entries(count).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([w]) => w).join(' ')
}

// ============ 尝试网关向量化，失败降级本地哈希 ============
async function embedTexts(texts) {
  try {
    const res = await cloud.callFunction({
      name: 'aiGateway',
      data: { action: 'embedding', payload: { texts } }
    })
    const result = res.result || {}
    if (result.ok && Array.isArray(result.data.embeddings) && result.data.embeddings.length === texts.length) {
      return { embeddings: result.data.embeddings, mode: 'gateway' }
    }
  } catch (e) {
    console.warn('网关向量化失败，降级本地哈希:', e.message)
  }
  return { embeddings: texts.map(localHashEmbedding), mode: 'local-hash-256' }
}

exports.main = async (event) => {
  const courseName = (event && event.courseName) || '数据结构'
  const courseId = (event && event.courseId) || ''
  const startedAt = Date.now()

  try {
    // 幂等：先清理旧的官方块
    try {
      await db.collection('kb_chunks').where({
        sourceType: 'official',
        title: db.RegExp({ regexp: '^' + courseName })
      }).remove()
    } catch (e) {
      console.warn('清理旧块失败（集合可能为空）:', e.message)
    }

    let total = 0
    const detail = []
    const allChunks = []

    OFFICIAL_CONTENT.forEach(unit => {
      const pieces = chunkContent(unit.content)
      pieces.forEach((piece, idx) => {
        allChunks.push({
          courseId: String(courseId || ''),
          noteId: `official_${courseName}_${unit.title}_${idx}`,
          title: `${courseName}·${unit.title}`,
          sourceType: 'official',
          content: piece,
          keywords: extractKeywords(piece),
          createdAt: new Date().toISOString()
        })
      })
      detail.push(`${unit.title}: ${pieces.length} 块`)
    })

    // 向量化（网关优先，降级本地哈希）
    const { embeddings, mode } = await embedTexts(allChunks.map(c => c.content))

    for (let i = 0; i < allChunks.length; i++) {
      allChunks[i].embedding = embeddings[i] || []
      await db.collection('kb_chunks').add({ data: allChunks[i] })
      total++
    }

    return {
      ok: true,
      courseName,
      totalChunks: total,
      embeddingMode: mode,
      detail,
      durationMs: Date.now() - startedAt
    }
  } catch (error) {
    return { ok: false, error: String(error.message || error) }
  }
}
