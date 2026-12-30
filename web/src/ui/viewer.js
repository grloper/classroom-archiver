import { el, mount, icon, providerIcon } from '../util/dom.js';
import { safeUrl, linkHost, openLabel, underGoogle } from '../util/links.js';
import { shownName } from '../util/paths.js';
import { bytesToSize, formatDate, dueLabel, providerLabel, materialTypeLabel, isKnownType } from '../util/format.js';
import { countGraph } from '../archive/format.js';
import { applyFilters, emptyFilters, collectTypes, collectProviders } from './filters.js';
import { openAttachment } from './preview.js';
import { renderReport } from './reportPanel.js';
import { isPhone, onPhoneChange } from './phone.js';
import { openLayer } from './back.js';

/**
 * The interactive dashboard: course sidebar + searchable, filterable content.
 * On a phone it follows Google Classroom's own app: the list of classes first,
 * then one class at a time, and Back returns to the list.
 * Returns a DOM node. Re-renders only the content region on filter changes so
 * the search box keeps focus.
 */
export function renderViewer(loaded) {
  const graph = loaded.graph;
  const filters = emptyFilters();
  let selectedCourseId = null; // null → all courses
  let selectedTopicId = null;
  const expandedSidebarCourses = new Set();
  const collapsedTopics = new Set();
  let allTopicsCollapsed = false;
  let leaveCourse = null; // Phone: closes the class on screen.
  let leaveSearch = null; // Phone: ends a search or a filter over all classes.
  const chips = []; // [button, is it on?]
  let listScroll = 0; // Phone: where the list of classes was left.

  const allTypes = collectTypes(graph);
  const allProviders = collectProviders(graph);

  const report = renderReport(loaded.archive, { integrity: loaded.integrity });

  const sidebar = el('aside', { class: 'sidebar' });
  const content = el('div', { class: 'view-content' });

  // ---- Toolbar (built once, persistent) ----
  const searchInput = el('input', {
    type: 'search',
    placeholder: SEARCH_HINT,
    'aria-label': 'Search',
    oninput: () => {
      filters.query = searchInput.value;
      noteSearch();
      renderContent();
    }
  });
  const typeChips = allTypes.map((t) =>
    chip(materialTypeLabel(t), () => toggleIn(filters.types, t), () => filters.types.includes(t))
  );
  const providerChips = allProviders.map((p) =>
    chip(providerLabel(p), () => toggleIn(filters.providers, p), () => filters.providers.includes(p))
  );
  const downloadedChip = chip('Downloaded only', () => {
    filters.downloadedOnly = !filters.downloadedOnly;
  }, () => filters.downloadedOnly);

  const collapseAllChip = chip(allTopicsCollapsed ? 'Expand All Topics' : 'Collapse All Topics', () => {
    allTopicsCollapsed = !allTopicsCollapsed;
    if (allTopicsCollapsed) {
      for (const c of graph.courses) {
        for (const t of c.topics) collapsedTopics.add(t.id);
      }
    } else {
      collapsedTopics.clear();
    }
  }, () => allTopicsCollapsed);

  collapseAllChip.classList.add('collapse-all');

  const filterRow = el('div', { class: 'filter-row' }, [
    collapseAllChip,
    allTypes.length ? el('span', { class: 'filter-label' }, 'Type') : null,
    ...typeChips,
    allProviders.length ? el('span', { class: 'filter-label', style: { marginLeft: '6px' } }, 'Source') : null,
    ...providerChips,
    loaded.hasFiles ? downloadedChip : null
  ]);

  // Phone only: the way back to the list, and one topic at a time.
  const backBtn = el('button', { class: 'icon-btn back-btn', 'aria-label': 'All classes', title: 'All classes', onClick: () => (leaveCourse ? leaveCourse() : showList()) }, icon('back', { size: 20 }));
  const topicSelect = el('select', {
    class: 'topic-select',
    'aria-label': 'Topic',
    onChange: () => {
      selectedTopicId = topicSelect.value || null;
      renderContent();
      toTop();
    }
  });

  const toolbar = el('div', { class: 'toolbar' }, [
    el('div', { class: 'searchbar' }, [
      backBtn,
      el('label', { class: 'search-input' }, [icon('search', { size: 18 }), searchInput])
    ]),
    topicSelect,
    filterRow
  ]);

  function chip(label, onToggle, isActive) {
    const node = el('button', { class: 'chip', onClick: () => { onToggle(); node.classList.toggle('active'); noteSearch(); renderContent(); } }, label);
    if (isActive()) node.classList.add('active');
    chips.push([node, isActive]);
    return node;
  }
  function toggleIn(arr, value) {
    const i = arr.indexOf(value);
    if (i === -1) arr.push(value); else arr.splice(i, 1);
  }

  // ---- One class at a time (phone) ----
  const toTop = (top = 0) => window.scrollTo?.({ top, behavior: 'instant' });

  function selectCourse(id) {
    selectedCourseId = id;
    selectedTopicId = null;
    filters.courseId = id;
  }

  const isNarrowed = () => Boolean(filters.query.trim() || filters.types.length || filters.providers.length || filters.downloadedOnly);

  function clearFilters() {
    Object.assign(filters, emptyFilters(), { courseId: selectedCourseId });
    searchInput.value = '';
    for (const [node, isActive] of chips) node.classList.toggle('active', isActive());
  }

  /** A search over the list of classes is one step of Back, like in Google's apps. */
  function noteSearch() {
    if (leaveSearch || !isPhone() || selectedCourseId !== null || !isNarrowed()) return;
    leaveSearch = openLayer(({ byBack }) => {
      leaveSearch = null;
      if (isNarrowed()) {
        clearFilters();
        renderContent();
        toTop();
      } else if (byBack) window.history.back(); // The search was already emptied by hand: this press means the page.
    });
  }

  /** Back to the list as it was: a search or a filter made inside a class ends with it. */
  function showList() {
    leaveCourse = null;
    clearFilters();
    selectCourse(null);
    renderSidebar();
    renderContent();
    toTop(listScroll);
  }

  function openCourse(id) {
    listScroll = window.scrollY || 0;
    selectCourse(id);
    leaveCourse = openLayer(showList);
    renderSidebar();
    renderContent();
    toTop();
  }

  function courseCard(course) {
    const topics = course.topics || [];
    const items = topics.reduce((n, t) => n + (t.materials || []).length, 0);
    const about = [course.section, course.teacher].filter(Boolean).join(' · ');
    return el('button', { class: 'course-card', dir: 'auto', onClick: () => openCourse(course.id) }, [
      el('span', { class: 'cc-name' }, course.name || 'Untitled course'),
      about ? el('span', { class: 'cc-about' }, about) : null,
      el('span', { class: 'cc-count' }, el('bdi', { dir: 'ltr' }, `${items} ${items === 1 ? 'item' : 'items'}`))
    ]);
  }

  /** The phone's extra controls say where we are. */
  function renderPlace() {
    root.classList.toggle('in-course', selectedCourseId !== null);
    const course = (graph.courses || []).find((c) => c.id === selectedCourseId);
    searchInput.setAttribute('placeholder', isPhone() ? (course ? 'Search this class…' : 'Search all classes…') : SEARCH_HINT);
    mount(topicSelect, [
      el('option', { value: '' }, 'All topics'),
      ...(course?.topics || []).map((t) => el('option', { value: t.id }, `${t.title || 'Untitled topic'} (${(t.materials || []).length})`))
    ]);
    topicSelect.value = selectedTopicId || '';
  }

  // ---- Sidebar ----
  function renderSidebar() {
    const counts = countGraph(graph);
    const titleRow = el('div', { class: 'sidebar-header' }, [
      el('div', { class: 'sidebar-title' }, `Courses · ${counts.courses}`),
      el('button', {
        class: 'btn tiny ghost',
        title: 'Toggle expand all sidebar topics',
        onClick: (e) => {
          e.stopPropagation();
          const coursesList = graph?.courses || [];
          if (expandedSidebarCourses.size === coursesList.length) {
            expandedSidebarCourses.clear();
          } else {
            coursesList.forEach((c) => expandedSidebarCourses.add(c.id));
          }
          renderSidebar();
        }
      }, icon('chevron', { size: 12 }))
    ]);

    function courseItem(course, active, iconName) {
      return el('div', {
        class: `course-item${active ? ' active' : ''}`,
        onClick: () => {
          if (course.id === null && leaveCourse) return leaveCourse(); // Opened while this was a phone page.
          selectedCourseId = course.id;
          selectedTopicId = null;
          filters.courseId = course.id;
          renderSidebar();
          renderContent();
          sidebar.parentElement?.querySelector('.main')?.scrollTo?.({ top: 0 });
        }
      }, [
        icon(iconName, { size: 17 }),
        el('span', { class: 'ci-name' }, course.name),
        el('span', { class: 'ci-count' }, String(course.count))
      ]);
    }

    const items = [titleRow];
    items.push(courseItem({ id: null, name: 'All courses', count: counts.materials }, selectedCourseId === null, 'home'));

    for (const c of graph?.courses || []) {
      let items2 = 0;
      const topicsList = c.topics || [];
      for (const t of topicsList) items2 += (t.materials || []).length;

      const isExpanded = expandedSidebarCourses.has(c.id);
      const isActive = selectedCourseId === c.id && !selectedTopicId;
      
      const toggleBtn = el('span', {
        class: 'ci-toggle',
        onClick: (e) => {
          e.stopPropagation();
          if (isExpanded) expandedSidebarCourses.delete(c.id);
          else expandedSidebarCourses.add(c.id);
          renderSidebar();
        }
      }, icon(isExpanded ? 'chevron-down' : 'chevron', { size: 13 }));

      const cItem = el('div', {
        class: `course-item${isActive ? ' active' : ''}`,
        onClick: () => {
          selectedCourseId = c.id;
          selectedTopicId = null;
          filters.courseId = c.id;
          renderSidebar();
          renderContent();
          sidebar.parentElement?.querySelector('.main')?.scrollTo?.({ top: 0 });
        }
      }, [
        topicsList.length ? toggleBtn : el('span', { style: { width: '13px' } }),
        icon('book', { size: 16 }),
        el('span', { class: 'ci-name', dir: 'auto' }, c.name || 'Untitled course'),
        el('span', { class: 'ci-count' }, String(items2))
      ]);

      items.push(cItem);

      if (isExpanded && topicsList.length) {
        const topicNodes = topicsList.map((t) => {
          const isTopicActive = selectedCourseId === c.id && selectedTopicId === t.id;
          return el('div', {
            class: `sidebar-topic-item${isTopicActive ? ' active' : ''}`,
            onClick: () => {
              selectedCourseId = c.id;
              selectedTopicId = t.id;
              filters.courseId = c.id;
              renderSidebar();
              renderContent();
              setTimeout(() => {
                const elTopic = document.getElementById(`topic-${t.id}`);
                if (elTopic) elTopic.scrollIntoView({ behavior: 'smooth', block: 'start' });
              }, 50);
            }
          }, [
            icon('folder', { size: 13 }),
            el('span', { class: 'sti-title' }, t.title || 'Untitled topic'),
            el('span', { class: 'sti-count' }, String((t.materials || []).length))
          ]);
        });
        items.push(el('div', { class: 'sidebar-topics' }, topicNodes));
      }
    }
    mount(sidebar, items);
  }

  // ---- Content ----
  function renderContent() {
    renderPlace();
    const filtered = applyFilters(graph, filters);

    if (selectedTopicId) {
      (filtered.courses || []).forEach((c) => {
        c.topics = (c.topics || []).filter((t) => t.id === selectedTopicId);
      });
      filtered.courses = (filtered.courses || []).filter((c) => (c.topics || []).length);
    }

    const counts = countGraph(filtered);

    if (!(filtered.courses || []).length) {
      mount(content, emptyState('No matching items', 'Try clearing the search or filters.'));
      return;
    }

    const nodes = [];
    if (selectedCourseId === null && !selectedTopicId) {
      if (report) nodes.push(report);
      nodes.push(statRow(counts, loaded.hasFiles));
    }
    const listOnly = isPhone() && selectedCourseId === null && !isNarrowed();
    root.classList.toggle('course-list', listOnly);
    if (listOnly) {
      nodes.push(el('div', { class: 'course-cards' }, filtered.courses.map(courseCard)));
      mount(content, nodes);
      return;
    }
    for (const course of filtered.courses || []) {
      nodes.push(renderCourse(course));
    }
    mount(content, nodes);
  }

  function renderCourse(course) {
    const children = [courseHero(course)];
    const visibleTopics = (course.topics || []).filter((t) => (t.materials || []).length);
    if (!visibleTopics.length) {
      children.push(emptyState('Nothing here yet', 'No items match the current filters in this course.'));
    }
    for (const topic of visibleTopics) {
      children.push(renderTopic(topic));
    }
    return el('section', { style: { marginBottom: '32px' } }, children);
  }

  function renderTopic(topic) {
    const isCollapsed = collapsedTopics.has(topic.id);
    const matsList = topic.materials || [];
    const head = el('div', {
      class: 'topic-head',
      style: { cursor: 'pointer', userSelect: 'none' },
      onClick: () => {
        if (isCollapsed) collapsedTopics.delete(topic.id);
        else collapsedTopics.add(topic.id);
        renderContent();
      }
    }, [
      icon(isCollapsed ? 'chevron' : 'chevron-down', { size: 14 }),
      icon('folder', { size: 15 }),
      topic.title || 'Untitled topic',
      el('span', { class: 'th-line' }),
      el('span', { class: 'small muted' }, `${matsList.length} items`)
    ]);

    const mats = isCollapsed ? null : matsList.map(renderMaterial);

    return el('div', { class: 'topic', id: `topic-${topic.id}` }, [
      head,
      mats ? el('div', { class: 'topic-materials' }, mats) : null
    ].filter(Boolean));
  }

  function renderMaterial(mat) {
    const type = isKnownType((mat.type || 'material').toLowerCase()) ? (mat.type || 'material').toLowerCase() : 'other';
    const iconName = type === 'announcement' ? 'clipboard' : type === 'material' ? 'book' : 'clipboard';
    const meta = [el('span', { class: `badge type-${type}` }, materialTypeLabel(type))];
    if (mat.due_date) {
      meta.push(el('span', { class: 'badge due' }, [icon('calendar', { size: 13 }), dueLabel(mat.due_date) || formatDate(mat.due_date)]));
    }
    if (mat.state) meta.push(el('span', { class: 'badge' }, mat.state === 'DRAFT' ? 'Draft' : mat.state));
    if (mat.max_points != null) meta.push(el('span', { class: 'badge' }, `${mat.max_points} points`));
    const classroomUrl = safeUrl(mat.source_url || mat.alternateLink || mat.url || (mat.raw && mat.raw.alternateLink) || (mat.synthetic ? null : buildClassroomItemUrl(mat)));
    if (classroomUrl) {
      meta.push(el('a', {
        class: 'badge',
        href: classroomUrl,
        target: '_blank',
        rel: 'noopener noreferrer',
        onClick: (e) => e.stopPropagation()
      }, [icon('external', { size: 13 }), openLabel(classroomUrl)]));
    }

    const body = [
      el('div', { class: 'material-title', dir: 'auto' }, mat.title || 'Untitled'),
      el('div', { class: 'material-meta' }, meta)
    ];
    if (mat.description) body.push(...longText(mat.description));
    if (mat.choices?.length) body.push(el('ul', { class: 'material-choices', dir: 'auto' }, mat.choices.map((c) => el('li', {}, c))));
    if (Array.isArray(mat.rubric?.criteria)) body.push(renderRubric(mat.rubric));
    for (const sub of mat.submissions || []) body.push(renderSubmission(sub, mat));
    const attList = mat.attachments || [];
    if (attList.length) {
      body.push(el('div', { class: 'attach-list' }, attList.map(renderAttachment)));
    }

    return el('div', { class: 'material' }, [
      el('div', { class: 'material-head' }, [
        el('div', { class: `material-icon ${type}` }, icon(iconName, { size: 19 })),
        el('div', { class: 'material-body' }, body)
      ])
    ]);
  }

  function renderSubmission(sub, mat) {
    const facts = [
      Object.hasOwn(SUBMISSION_STATES, sub.state) ? SUBMISSION_STATES[sub.state] : null,
      sub.late ? 'Late' : null,
      sub.grade != null ? `Grade: ${sub.grade}${mat.max_points != null ? ` / ${mat.max_points}` : ''}` : null
    ].filter(Boolean).join(' · ');
    if (!facts && sub.answer == null) return null;
    return el('div', { class: 'submission' }, [
      el('div', { class: 'small' }, [el('strong', {}, 'My work'), facts ? ` · ${facts}` : '']),
      ...(sub.answer != null ? longText(sub.answer) : [])
    ]);
  }

  /** On a phone long text starts with a few lines and a button; on a computer it has a box of its own. */
  function longText(value) {
    const text = String(value);
    const box = el('div', { class: 'material-desc', dir: 'auto' }, text);
    const perLine = Math.max(28, ((window.innerWidth || 360) - 110) / 6.5);
    if (text.split('\n').reduce((n, line) => n + Math.max(1, Math.ceil(line.length / perLine)), 0) <= 6) return [box];
    const more = el('button', {
      class: 'link-btn show-more',
      onClick: () => { more.textContent = box.classList.toggle('whole') ? 'Show less' : 'Show all'; }
    }, 'Show all');
    box.classList.add('long');
    return [box, more];
  }

  function renderAttachment(att) {
    const downloaded = ['complete', 'partial'].includes(att.status) && att.local_path;
    const isSubmission = att.is_submission || (att.filename && att.filename.startsWith('[My Submission]'));
    const classes = ['attach'];
    if (downloaded) classes.push('downloaded');
    if (!downloaded && !att.source_url && !att.download_url) classes.push('reference');
    
    let sub = downloaded
      ? `${providerLabel(att.provider)} · ${bytesToSize(att.bytes)}`
      : linkHost(att.source_url) || linkHost(att.download_url) ? `${providerLabel(att.provider)} · opens ${linkHost(att.source_url) || linkHost(att.download_url)}` : providerLabel(att.provider);

    if (att.status === 'failed') { sub = `Not saved: ${att.reason || att.skipped_reason || 'no reason was recorded'}`; classes.push('failed'); }
    if (att.status === 'partial') { sub = att.reason || `Partly saved · ${sub}`; classes.push('partial'); }
    if (att.status === 'folder') sub = 'Drive folder · its files follow';
    // Whatever the archive says about it, the button names the site that it leads to.
    const host = downloaded ? '' : linkHost(att.source_url) || linkHost(att.download_url);
    if (host && !sub.endsWith(`opens ${host}`) && !underGoogle(host)) sub = `${sub} · opens ${host}`;
    if (att.from_text) sub = `Linked in the text · ${sub}`;
    if (att.folder_path) sub = `In ${att.folder_path} · ${sub}`;
    if (isSubmission) sub = `Submission · ${sub}`;

    const cleanTitle = shownName(att.filename.replace(/^\[My Submission\]\s*/, ''));

    return el('button', {
      class: classes.join(' '),
      title: [shownName(att.filename), host && `Opens ${host}`, att.reason, att.help].filter(Boolean).join('\n'),
      onClick: () => openAttachment(loaded, att)
    }, [
      el('div', { class: 'attach-ic' }, icon(providerIcon(att.provider), { size: 16 })),
      el('div', { class: 'attach-info' }, [
        el('div', { class: 'attach-name', dir: 'auto' }, [
          isSubmission ? el('span', { class: 'badge small', style: { marginRight: '6px', background: 'var(--primary-soft)', color: 'var(--primary-strong)' } }, 'My Submission') : null,
          cleanTitle
        ].filter(Boolean)),
        el('div', { class: 'attach-sub' }, sub)
      ]),
      icon(downloaded ? 'eye' : 'external', { size: 15 })
    ]);
  }

  function courseHero(course) {
    const meta = [];
    if (course.teacher) meta.push(el('span', {}, [icon('book', { size: 15 }), course.teacher]));
    if (course.section) meta.push(el('span', {}, [icon('folder', { size: 15 }), course.section]));
    if (course.room) meta.push(el('span', {}, [icon('home', { size: 15 }), `Room ${course.room}`]));
    if (course.created_at) meta.push(el('span', {}, [icon('calendar', { size: 15 }), formatDate(course.created_at)]));
    const children = [el('h1', { dir: 'auto' }, course.name)];
    if (meta.length) children.push(el('div', { class: 'ch-meta' }, meta));
    if (course.description) children.push(el('div', { class: 'ch-desc', dir: 'auto' }, course.description));
    return el('div', { class: 'course-hero' }, children);
  }

  const main = el('main', { class: 'main' }, [
    el('div', { class: 'main-inner' }, [toolbar, content])
  ]);
  const root = el('div', { class: 'viewer' }, [sidebar, main]);
  renderSidebar();
  renderContent();
  // Turned sideways or resized: the same place, laid out for the new width.
  onPhoneChange(root, () => {
    if (isPhone() && selectedCourseId !== null) leaveCourse ??= openLayer(showList, { under: true });
    if (selectedTopicId) expandedSidebarCourses.add(selectedCourseId);
    renderSidebar();
    renderContent();
  });
  return root;
}

const SEARCH_HINT = 'Search courses, assignments, files…';

function renderRubric({ criteria }) {
  const words = (...parts) => parts.filter((p) => p != null && p !== '').join(': ');
  return el('details', { class: 'submission' }, [
    el('summary', { class: 'small' }, `Rubric · ${criteria.length} criteria`),
    el('ul', { class: 'material-choices', dir: 'auto' }, criteria.map((c) => el('li', {}, [
      words(c?.title, c?.description),
      el('ul', {}, (Array.isArray(c?.levels) ? c.levels : []).map((l) => el('li', {}, words(l?.points != null ? `${l.points} points` : '', l?.title, l?.description))))
    ])))
  ]);
}

const SUBMISSION_STATES = {
  NEW: 'Not opened', CREATED: 'Not handed in', TURNED_IN: 'Handed in', RETURNED: 'Returned', RECLAIMED_BY_STUDENT: 'Taken back'
};

function statRow(counts, hasFiles) {
  const stats = [
    ['Courses', counts.courses],
    ['Items', counts.materials],
    ['Attachments', counts.attachments]
  ];
  if (hasFiles) stats.push(['Downloaded', bytesToSize(counts.bytes)]);
  return el('div', { class: 'stat-row' }, stats.map(([label, val]) =>
    el('div', { class: 'stat' }, [
      el('div', { class: 's-val' }, String(val)),
      el('div', { class: 's-label' }, label)
    ])
  ));
}

function emptyState(title, subtitle) {
  return el('div', { class: 'empty' }, [
    el('div', { class: 'empty-ic' }, icon('search', { size: 40 })),
    el('h3', {}, title),
    el('p', { class: 'muted' }, subtitle)
  ]);
}

function buildClassroomItemUrl(mat) {
  if (!mat || !mat.id) return null;
  const parts = String(mat.id).split(':');
  if (parts.length >= 3) {
    const courseId = parts[0];
    const type = parts[1];
    const itemRealId = parts.slice(2).join(':');
    if (type === 'courseWork') return `https://classroom.google.com/c/${courseId}/a/${itemRealId}`;
    if (type === 'material') return `https://classroom.google.com/c/${courseId}/m/${itemRealId}`;
    if (type === 'announcement') return `https://classroom.google.com/c/${courseId}/p/${itemRealId}`;
    return `https://classroom.google.com/c/${courseId}`;
  }
  if (mat.course_id) return `https://classroom.google.com/c/${mat.course_id}`;
  return null;
}
