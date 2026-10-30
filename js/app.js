/**
 * UI for the CSE 2407 grade calculator.
 *
 * State lives in one object and is written to localStorage on every change.
 * Every edit re-scores from scratch and repaints; there is no incremental
 * update path to get out of step with the engine.
 */

(function () {
  'use strict';

  /**
   * Where this app is served from, sub-path included.
   *
   * Taken from this script's own URL rather than assumed to be the origin
   * root, so the app works unchanged at https://example.com/ or at
   * https://example.com/CSE2407/. The browser has already resolved that URL,
   * which makes it the one source of truth that cannot be wrong.
   */
  var APP_BASE = (function () {
    var scripts = document.getElementsByTagName('script');
    for (var i = scripts.length - 1; i >= 0; i--) {
      var src = scripts[i].src || '';
      if (/\/js\/app\.js(\?|$)/.test(src)) return src.replace(/\/js\/app\.js.*$/, '');
    }
    return location.origin;
  })();

  var STORAGE_KEY = 'cse2407.progress';
  var THEME_KEY = 'cse2407.theme';
  var TOKEN_KEY = 'cse2407.syncToken';
  var SYNC_POLL_MS = 5000;
  var FILE_VERSION = 2;
  var EXAM_KEYS = ['exam1', 'exam2', 'exam3'];

  /* ------------------------------------------------------------- state --- */

  var state = {
    ratings: {},        // assessment id -> 'P' | 'D' | 'S'
    zyScores: {},       // assessment id -> string entered in the 0-10 box
    exams: { exam1: null, exam2: null, exam3: null },
    specialTopics: null, // syllabus 6: the up-to-2-point bonus component
    open: {},           // goal key -> expanded?
    /**
     * Where each rating came from: target -> { source, at, strength }. Canvas
     * and Gradescope cover different ground and mark at different times, so a
     * scrape is merged against this rather than written over the top.
     */
    provenance: {},
    officialGoals: {},  // goal key -> the rating Canvas says the instructors gave
    syncs: {},          // source name -> { at, matched, rows, skipped, unmatched }
  };

  var results = null;
  var filterText = '';
  var hideSpent = false; // hide rows that can no longer change the grade

  /* --------------------------------------------------- derived structure -- */

  /**
   * The full structure, with LG 0's subgoals 0.1 and 0.2 restored from the
   * syllabus. Everything downstream scores against this.
   */
  var DATA = applySyllabus(ASSESSMENT_DATA);

  var byId = {};
  DATA.assessments.forEach(function (a) { byId[a.id] = a; });

  var SPECIAL_TOPICS = specialTopicsAssessments(DATA);

  /**
   * Where each assessment counts, and which other assessment is the same
   * piece of work graded on another axis. Static, so built once.
   */
  var RELATIONS = buildRelations(DATA, {
    looseName: looseName,
    parseLgTags: parseLgTags,
  });

  /** Assessment ids that a subgoal or global list actually references. */
  var countedIds = (function () {
    var set = new Set();
    Object.values(DATA.learningGoals).forEach(function (goal) {
      Object.values(goal.subgoals || {}).forEach(function (sg) {
        sg.assessments.forEach(function (id) { set.add(id); });
      });
      (goal.global_assessments || []).forEach(function (id) { set.add(id); });
    });
    return set;
  })();

  /**
   * Assessments belonging to no subgoal. After reconciliation this is just the
   * two Special Topics rows, which the syllabus treats as a separate bonus
   * component rather than part of a learning goal.
   */
  function uncountedList() {
    return DATA.assessments.filter(function (a) {
      return !countedIds.has(a.id) && SPECIAL_TOPICS.indexOf(a) < 0;
    });
  }

  /** Assessments scored by a goal that takes the second-lowest grade. */
  var SECOND_LOWEST_IDS = (function () {
    var set = new Set();
    SECOND_LOWEST_GOALS.forEach(function (key) {
      var goal = DATA.learningGoals[key];
      if (!goal) return;
      Object.values(goal.subgoals || {}).forEach(function (sg) {
        sg.assessments.forEach(function (id) { set.add(id); });
      });
      (goal.global_assessments || []).forEach(function (id) { set.add(id); });
    });
    return set;
  })();

  /** Assessments rated by counting P marks (LG 0.3's typesetting). */
  var COUNTED_IDS = (function () {
    var set = new Set();
    Object.values(DATA.learningGoals).forEach(function (goal) {
      Object.values(goal.subgoals || {}).forEach(function (sg) {
        if (sg.pCount) sg.pCount.assessments.forEach(function (id) { set.add(id); });
      });
    });
    return set;
  })();

  var isTypesettingDemo = function (a) { return /typesetting-only demo/i.test(a.name); };

  /** The scored counted subgoal (0.3), for chips that quote its count. */
  function countedSubgoal() {
    var found = null;
    Object.values(results.goals).forEach(function (goal) {
      Object.values(goal.subgoals).forEach(function (sg) { if (sg.pCount) found = sg; });
    });
    return found;
  }

  /**
   * The typesetting policy changed on 2026-10-30. For three weeks the page
   * calls that out -- the banner, the "new rule" tags -- and then the rule
   * simply reads as the rule. Local midnight, so it shows through 20 Nov.
   */
  var POLICY_NEWS_UNTIL = new Date(2026, 10, 21);
  function policyNewsShowing() { return Date.now() < POLICY_NEWS_UNTIL.getTime(); }

  /** Unhide the static policy notices while they are still news. */
  function revealPolicyNews() {
    var showing = policyNewsShowing();
    document.querySelectorAll('[data-policy-news]').forEach(function (node) {
      node.hidden = !showing;
    });
  }

  /** Assessments that can actually move the grade. */
  function gradableIds() {
    return Array.from(countedIds);
  }

  var isZyBooks = function (a) { return /zybooks/i.test(a.name); };

  var GOAL_KEYS = Object.keys(DATA.learningGoals).sort(function (a, b) {
    return Number(a) - Number(b);
  });

  /* ------------------------------------------------------------- helpers -- */

  function $(sel) { return document.querySelector(sel); }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function chipClass(rating) {
    if (rating === 'P' || rating === 'A') return 'chip chip--p';
    if (rating === 'D' || rating === 'B') return 'chip chip--d';
    if (rating === 'S' || rating === 'T') return 'chip chip--s';
    return 'chip chip--none';
  }

  function plural(n, one, many) { return n === 1 ? one : (many || one + 's'); }

  /**
   * Keep a zyBooks box on the 0-10 scale without fighting the person typing.
   *
   * Half-finished entries are legal -- "", "9.", ".5" all have to survive a
   * keystroke, or a decimal can never be typed at all. Only what can never
   * become a valid score is refused: other characters, a second point, and
   * anything over 10.
   */
  function cleanZyEntry(raw, previous) {
    var text = String(raw == null ? '' : raw).replace(/[^0-9.]/g, '');
    var parts = text.split('.');
    if (parts.length > 2) text = parts[0] + '.' + parts.slice(1).join('');
    if (text === '') return '';
    if (text === '.') return '0.';
    var n = Number(text);
    if (!Number.isFinite(n) || n > 10) return previous;
    return text;
  }

  var toastTimer = null;
  function toast(message) {
    var node = $('#toast');
    node.textContent = message;
    node.classList.add('toast--on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { node.classList.remove('toast--on'); }, 2600);
  }

  /* ------------------------------------------------------------ storage -- */

  function save() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        version: FILE_VERSION,
        savedAt: new Date().toISOString(),
        ratings: state.ratings,
        zyScores: state.zyScores,
        exams: state.exams,
        specialTopics: state.specialTopics,
        provenance: state.provenance,
        officialGoals: state.officialGoals,
        syncs: state.syncs,
      }));
    } catch (err) {
      $('#save-state').textContent = 'Not saved: this browser is blocking storage';
    }
  }

  function restore() {
    var raw;
    try { raw = localStorage.getItem(STORAGE_KEY); } catch (err) { return; }
    if (!raw) return;
    try { adopt(JSON.parse(raw)); } catch (err) { /* corrupt entry, start fresh */ }
  }

  /**
   * Take ratings from a parsed save file, discarding anything that is not a
   * rating this app understands. A hand-edited or stale file can no longer
   * push junk into the arithmetic.
   */
  function adopt(payload) {
    if (!payload || typeof payload !== 'object') throw new Error('not an object');

    var ratings = {};
    var source = payload.ratings || payload.studentRatings || {};
    Object.keys(source).forEach(function (key) {
      var id = Number(key);
      if (byId[id] && isValidRating(source[key])) ratings[id] = source[key];
    });

    var zy = {};
    Object.keys(payload.zyScores || {}).forEach(function (key) {
      var id = Number(key);
      var n = Number(payload.zyScores[key]);
      if (byId[id] && !Number.isNaN(n) && n >= 0 && n <= 10) zy[id] = String(payload.zyScores[key]);
    });

    var exams = { exam1: null, exam2: null, exam3: null };
    var examSource = payload.exams || payload.examRatings || {};
    EXAM_KEYS.forEach(function (key) {
      if (isValidExamRating(examSource[key])) exams[key] = examSource[key];
    });

    state.ratings = ratings;
    state.zyScores = zy;
    state.exams = exams;
    if (isValidRating(payload.specialTopics)) state.specialTopics = payload.specialTopics;
    if (payload.provenance && typeof payload.provenance === 'object') {
      state.provenance = payload.provenance;
    }
    if (payload.officialGoals && typeof payload.officialGoals === 'object') {
      state.officialGoals = payload.officialGoals;
    }
    if (payload.syncs && typeof payload.syncs === 'object') state.syncs = payload.syncs;
  }

  function countDropped(payload) {
    var source = payload.ratings || payload.studentRatings || {};
    return Object.keys(source).filter(function (key) {
      return !(byId[Number(key)] && isValidRating(source[key]));
    }).length;
  }

  /* --------------------------------------------------------------- theme -- */

  var THEME_ORDER = ['auto', 'light', 'dark'];
  var THEME_FACE = { auto: ['◐', 'Match system'], light: ['☀', 'Light'], dark: ['☽', 'Dark'] };

  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme;
    var btn = $('#theme-btn');
    btn.querySelector('.icon-btn__glyph').textContent = THEME_FACE[theme][0];
    btn.querySelector('.icon-btn__text').textContent = THEME_FACE[theme][1];
    btn.setAttribute('aria-label', 'Colour theme: ' + THEME_FACE[theme][1] + '. Activate to change.');
    try { localStorage.setItem(THEME_KEY, theme); } catch (err) { /* ignore */ }
  }

  function cycleTheme() {
    var current = document.documentElement.dataset.theme || 'auto';
    applyTheme(THEME_ORDER[(THEME_ORDER.indexOf(current) + 1) % THEME_ORDER.length]);
  }

  /* --------------------------------------------------------------- score -- */

  /**
   * Start every assessment at S.
   *
   * The grade then only ever moves upward as real grades land, which is a
   * simpler story than a projection that drifts down from a provisional 18.
   * Exams stay blank because their lowest rating, T, is still worth a point:
   * "not sat yet" has to mean zero.
   */
  /**
   * Start every assessment at S, except the ones LG 0 scores.
   *
   * Assuming S elsewhere is safe because those subgoals take the
   * second-highest grade: an ungraded row sits at the bottom of the pile and
   * simply does not count, so the total only climbs as marks arrive.
   *
   * LG 0 takes the second-lowest, where the same assumption is ruinous and
   * wrong. Every unmarked row would be an S dragging the subgoal down, so
   * LG 0 would read S all semester and the A-range gate could never open
   * until the very last studio was marked. The rule is second-lowest of the
   * grades you actually have, so an unmarked row is left unmarked and the
   * engine leaves it out. (LG 0.3's typesetting is counted instead, where an
   * unmarked row and an S both simply are not a P; unmarked reads truer.)
   */
  function seedRatings() {
    DATA.assessments.forEach(function (a) {
      if (SECOND_LOWEST_IDS.has(a.id)) return;
      if (!isValidRating(state.ratings[a.id])) state.ratings[a.id] = 'S';
    });
    if (!isValidRating(state.specialTopics)) state.specialTopics = 'S';
  }

  function score() {
    results = calculateGrades(DATA, state.ratings, state.exams, {
      secondLowestGoals: SECOND_LOWEST_GOALS,
      includeSpecialTopics: true,
      specialTopics: state.specialTopics,
    });
  }

  function gradedCount() {
    return gradableIds().filter(function (id) {
      return isValidRating(state.ratings[id]);
    }).length;
  }

  /* ------------------------------------------------------ render: ladder -- */

  /** Letter thresholds keyed by the point total that first earns them. */
  var RUNG_AT = (function () {
    var map = {};
    GRADE_LADDER.forEach(function (rung) { map[rung.points] = rung.grade; });
    return map;
  })();

  var GATED_AT = { 28: true, 29: true, 30: true };

  function renderLadder() {
    var host = $('#ladder');
    host.textContent = '';

    var locked = results.lg0Rating !== 'P';
    var slot = 0;

    results.segments.forEach(function (segment, segIndex) {
      var fillVar = segment.kind === 'exam' ? 'var(--accent)'
        : segment.kind === 'bonus' ? 'var(--bonus)'
        : ({ P: 'var(--p)', D: 'var(--d)', S: 'var(--s)' }[segment.rating] || 'var(--slot-open)');

      for (var i = 0; i < segment.capacity; i++) {
        slot++;
        var point = slot;

        // Each segment fills its OWN slots. A goal that earned nothing shows
        // two empty cells rather than borrowing fill from later in the bar, so
        // the gaps mark exactly where points were lost.
        var filled = i < segment.filled;

        var node = el('div', 'slot');
        if (i === 0 && segIndex > 0) node.classList.add('slot--seg-start');
        if (point === 1) node.classList.add('slot--first');
        if (point === 30) node.classList.add('slot--last');
        if (segment.kind === 'bonus') node.classList.add('slot--bonus');
        if (filled) node.classList.add('slot--filled');

        // The ruler underneath measures point totals, which is a different
        // thing from where the points came from: the letter thresholds and the
        // LG 0 lock belong to it, not to the cells above.
        if (RUNG_AT[point]) node.classList.add('slot--rung');
        if (point === 20 || point === 30) node.classList.add('slot--rung-major');
        if (point === results.totalPoints && results.totalPoints > 0) node.classList.add('slot--here');
        if (locked && GATED_AT[point]) node.classList.add('slot--locked');

        var cell = el('div', 'slot__cell');
        if (filled) cell.style.setProperty('--fill', fillVar);
        cell.setAttribute('data-tip', segment.label + ': ' + segment.filled + ' of '
          + segment.capacity + ' points'
          + (RUNG_AT[point] ? ' · ' + RUNG_AT[point] + ' starts at ' + point : ''));
        node.appendChild(cell);

        var tick = el('div', 'slot__tick', RUNG_AT[point] || '');
        if (locked && GATED_AT[point]) {
          tick.setAttribute('data-tip', RUNG_AT[point] + ' needs LG 0 to be P. You can hold '
            + point + ' points and still not have it.');
        }
        node.appendChild(tick);

        host.appendChild(node);
      }
    });

    $('#ladder-alt').textContent = describeLadder();
  }

  function describeLadder() {
    var parts = results.segments.map(function (s) {
      return s.label + ' ' + s.filled + ' of ' + s.capacity;
    });
    return 'Points earned by source: ' + parts.join(', ')
      + '. Total ' + results.totalPoints + ' of ' + results.maxPoints
      + ', grade ' + results.letterGrade + '.';
  }

  function renderLadderLegend() {
    var host = $('#ladder-legend');
    host.textContent = '';
    GRADE_LADDER.slice().reverse().forEach(function (rung) {
      var node = el('span', '', rung.grade + ' · ' + rung.points);
      if (rung.grade === results.letterGrade) node.className = 'is-current';
      host.appendChild(node);
    });
  }

  function renderBreakdown() {
    var body = $('#breakdown-body');
    body.textContent = '';
    results.segments.forEach(function (segment) {
      var tr = el('tr');
      var th = el('th', '', segment.label + (segment.kind === 'goal' ? ' · ' + segment.name : ''));
      th.scope = 'row';
      tr.appendChild(th);
      var rating = el('td');
      var chip = el('b', chipClass(segment.rating), segment.rating || '–');
      rating.appendChild(chip);
      tr.appendChild(rating);
      tr.appendChild(el('td', '', String(segment.filled)));
      tr.appendChild(el('td', '', String(segment.capacity)));
      body.appendChild(tr);
    });
    $('#breakdown-total').textContent = String(results.totalPoints);
    $('#breakdown-max').textContent = String(results.maxPoints);
  }

  /* ----------------------------------------------------- render: summary -- */

  function renderSummary() {
    $('#grade-letter').textContent = results.letterGrade;
    $('#total-points').textContent = String(results.totalPoints);
    $('#max-points').textContent = String(results.maxPoints);
    $('#lg-points').textContent = String(results.lgPoints);
    $('#exam-points').textContent = String(results.examPoints);
    $('#graded-count').textContent = String(gradedCount());
    $('#gradable-count').textContent = String(gradableIds().length);

    var gate = $('#gate-state');
    var lg0Graded = Object.values(results.goals['0'].subgoals)
      .reduce(function (n, sg) { return n + sg.graded; }, 0);
    if (results.lg0Rating === 'P') {
      // P on no evidence is the syllabus rule, but saying so plainly stops it
      // reading as an achievement already banked.
      gate.textContent = lg0Graded
        ? 'Open · A range available'
        : 'Open · nothing marked against LG 0 yet';
      gate.className = 'gate gate--open';
    } else {
      var why = lg0Holdback();
      gate.textContent = 'Closed · LG 0 is ' + results.lg0Rating
        + (why ? ' (' + why + ')' : '') + ', so B+ is the ceiling';
      gate.className = 'gate gate--closed';
    }

    var next = $('#next-rung');
    next.textContent = '';
    if (results.gatedByLG0) {
      next.append(
        'You have ' + results.totalPoints + ' points, enough for ',
        Object.assign(el('b'), { textContent: results.uncappedGrade }),
        ', but LG 0 is ' + results.lg0Rating + ' so the grade is held at ',
        Object.assign(el('b'), { textContent: results.letterGrade }),
        '. Lift LG 0 to P to release it.',
      );
      return;
    }
    if (!results.nextRung) {
      next.textContent = 'Full marks. There is nothing above ' + results.maxPoints + ' points.';
      return;
    }
    var rung = results.nextRung;
    next.append(
      Object.assign(el('b'), { textContent: rung.pointsNeeded + ' more ' + plural(rung.pointsNeeded, 'point') }),
      ' reaches ',
      Object.assign(el('b'), { textContent: rung.grade }),
      rung.blockedByLG0 ? ' — and LG 0 has to be P as well.' : '.',
    );
  }

  /** Which LG 0 subgoals hold it below P, in a few words each. */
  function lg0Holdback() {
    return Object.values(results.goals['0'].subgoals)
      .filter(function (sg) { return sg.rating !== 'P'; })
      .map(function (sg) {
        if (sg.pCount && sg.pCount.rating !== 'P') {
          return sg.id + ': ' + sg.pCount.have + ' of ' + sg.pCount.proficient + ' '
            + sg.pCount.label + ' marks at P';
        }
        return sg.id + ' is ' + sg.rating;
      })
      .join('; ');
  }

  /* ---------------------------------------------------- render: blockers -- */

  function renderBlockers() {
    var host = $('#blockers-list');
    host.textContent = '';
    var items = [];

    GOAL_KEYS.forEach(function (key) {
      var goal = results.goals[key];
      if (goal.rating === 'P') return;

      Object.values(goal.subgoals).forEach(function (sg) {
        if (sg.rating === 'P') return;
        items.push({
          where: 'LG ' + key + '.' + sg.id.split('.')[1],
          what: sg.name + ' sits at ' + sg.rating + '.',
          detail: blockerDetail(sg),
          goalKey: key,
          weight: sg.rating === 'S' ? 0 : 1,
        });
      });

      if (goal.global.rating !== 'P' && goal.global.total > 0) {
        items.push({
          where: 'LG ' + key + ' global',
          what: 'Global assessments sit at ' + goal.global.rating + '.',
          detail: goal.global.liftsToP
            ? 'Raise ' + goal.global.liftsToP + ' more ' + plural(goal.global.liftsToP, 'grade') + ' to P.'
            : 'Already clear.',
          goalKey: key,
          weight: goal.global.rating === 'S' ? 0 : 1,
        });
      }
    });

    EXAM_KEYS.forEach(function (key, idx) {
      var exam = results.exams[key];
      if (exam.rating === 'A') return;
      items.push({
        where: 'Exam ' + (idx + 1),
        what: exam.rating ? 'Graded ' + exam.rating + ', worth ' + exam.points + '.'
          : 'Not graded, worth 0 so far.',
        detail: (4 - exam.points) + ' ' + plural(4 - exam.points, 'point') + ' still on the table.',
        goalKey: 'exams',
        weight: 2,
      });
    });

    if (items.length === 0) {
      var clear = el('li', 'blocker blocker--clear');
      clear.appendChild(el('span', 'blocker__where', 'Clear'));
      clear.appendChild(el('span', 'blocker__what', 'Every goal is at P and every exam is an A.'));
      host.appendChild(clear);
      return;
    }

    items.sort(function (a, b) { return a.weight - b.weight; });

    items.slice(0, 8).forEach(function (item) {
      var li = el('li', 'blocker');
      li.appendChild(el('span', 'blocker__where', item.where));
      var what = el('span', 'blocker__what');
      what.append(item.what + ' ', Object.assign(el('em'), { textContent: item.detail }));
      li.appendChild(what);
      var jump = el('button', 'blocker__jump', 'Open');
      jump.type = 'button';
      jump.addEventListener('click', function () {
        state.open[item.goalKey] = true;
        renderGoals();
        var target = document.getElementById('goal-' + item.goalKey);
        if (target) {
          target.scrollIntoView({ behavior: 'smooth', block: 'center' });
          target.querySelector('.goal__summary').focus();
        }
      });
      li.appendChild(jump);
      host.appendChild(li);
    });
  }

  /** What would lift one subgoal, for its line in the blockers list. */
  function blockerDetail(sg) {
    if (sg.pCount) {
      var parts = [];
      var c = sg.pCount;
      if (c.rating !== 'P') {
        var more = c.proficient - c.have;
        parts.push(c.have + ' of ' + c.proficient + ' ' + c.label + ' marks at P; '
          + more + ' more to go. Any typeset writeup counts, including the demo rows.');
      }
      if (sg.ranked.rating !== 'P') {
        parts.push('The code interviews read ' + sg.ranked.rating + (parts.length ? ' as well.' : '.'));
      }
      return parts.join(' ');
    }
    if (sg.graded === 0) return 'No grades recorded.';
    return sg.liftsToP
      ? 'Raise ' + sg.liftsToP + ' more ' + plural(sg.liftsToP, 'grade') + ' to P.'
      : 'Already clear.';
  }

  /* ------------------------------------------------------- render: goals -- */

  function matchesFilter(assessment) {
    return !filterText || assessment.name.toLowerCase().indexOf(filterText) !== -1;
  }

  function goalMatchesFilter(goalKey) {
    if (!filterText) return true;
    if (goalKey === 'exams') return 'exams'.indexOf(filterText) !== -1;
    var goal = DATA.learningGoals[goalKey];
    if (goal.name.toLowerCase().indexOf(filterText) !== -1) return true;
    var ids = [];
    Object.values(goal.subgoals || {}).forEach(function (sg) { ids = ids.concat(sg.assessments); });
    ids = ids.concat(goal.global_assessments || []);
    return ids.some(function (id) { return byId[id] && matchesFilter(byId[id]); });
  }

  function ratingControl(current, options, onPick, keyPrefix) {
    var group = el('div', 'rating');
    group.setAttribute('role', 'group');
    options.forEach(function (option) {
      var btn = el('button', 'rating__btn', option.label);
      btn.type = 'button';
      btn.dataset.rating = option.value === null ? '' : option.value;
      // Repaint rebuilds these, so they need a stable identity to be
      // refocused afterwards; without it, tabbing then pressing a rating
      // dumps the keyboard back at the top of the page.
      if (keyPrefix) btn.dataset.focusKey = keyPrefix + ':' + (option.value || 'none');
      btn.setAttribute('aria-pressed', String(current === option.value));
      btn.setAttribute('aria-label', option.title);
      btn.setAttribute('data-tip', option.title);
      btn.addEventListener('click', function () { onPick(option.value); });
      group.appendChild(btn);
    });
    return group;
  }

  var PDS_OPTIONS = [
    { value: 'P', label: 'P', title: 'Proficient, 2 points' },
    { value: 'D', label: 'D', title: 'Developing, 1 point' },
    { value: 'S', label: 'S', title: 'Starting, 0 points' },
  ];

  /**
   * LG 0 rows can be put back to unmarked.
   *
   * Everywhere else an unmarked row is shown as S and clicking S undoes a
   * mistake. LG 0 rows start genuinely unmarked, and an S there is not
   * neutral -- it is a real grade that can pull the second-lowest down -- so
   * there has to be a way back.
   */
  var PDS_CLEARABLE = PDS_OPTIONS.concat([
    { value: null, label: '–', title: 'Not graded yet' },
  ]);

  var EXAM_OPTIONS = [
    { value: 'A', label: 'A', title: 'Application, 4 points — satisfactory work on the '
      + 'free-response question, roughly an A on it' },
    { value: 'B', label: 'B', title: 'Baseline, 3 points — 80% on the multiple-choice questions' },
    { value: 'T', label: 'T', title: 'Attempted, 1 point — a good-faith attempt that does not '
      + 'reach baseline' },
    { value: null, label: '–', title: 'Not graded yet' },
  ];

  /**
   * Is this row finished with, for grade purposes?
   *
   * Only if the work behind it is finished with too. A writeup whose content
   * subgoal is at P but whose typesetting mark is still open is not spent --
   * greying it out or hiding it would tell the student to skip work they
   * genuinely still owe.
   */
  function isSpent(lv) {
    if (lv.status === 'at-p') return true;
    return lv.status === 'no-gain' && !lv.workCanHelp;
  }

  /**
   * Flags explaining a row's reach and whether it is spent.
   *
   * A subgoal cannot go above P, so once every subgoal an assessment feeds is
   * at P, doing it better changes nothing. That is worth saying plainly --
   * but only after checking the same work is not still needed elsewhere,
   * which for studios and writeups it very often is.
   */
  function rowFlags(assessment) {
    var lv = assessmentLeverage(assessment.id, RELATIONS, results, byId, state.ratings);
    var flags = [];

    if (lv.countsInSeveral) {
      var labels = lv.places.map(function (p) { return p.label; }).join(' and ');
      var f = el('span', 'flag flag--multi', 'counts in ' + labels);
      f.setAttribute('data-tip', 'One grade, counted in ' + lv.places.length + ' subgoals: '
        + lv.places.map(function (p) { return p.label + ' is ' + p.rating; }).join(', ') + '.');
      flags.push(f);
    }

    // Typesetting is counted, so a mark below P here is not a penalty, only
    // not one of the five. Say so on exactly those rows, or a column of red S
    // reads as damage. Unmarked rows need no chip: the group label covers it.
    var counted = COUNTED_IDS.has(assessment.id) && countedSubgoal();
    var mark = state.ratings[assessment.id];
    if (counted && counted.pCount.rating !== 'P' && (mark === 'D' || mark === 'S')) {
      var cf = el('span', 'flag flag--also', 'no penalty');
      cf.setAttribute('data-tip', 'Typesetting is counted, not ranked: only 2/2 marks count, '
        + counted.pCount.proficient + ' of them for P (you have ' + counted.pCount.have + '). '
        + 'This one is below 2/2, so it simply is not one of them; it does not pull '
        + counted.id + ' down.'
        + (!isTypesettingDemo(assessment) ? ' A resubmission at 2/2 would count.' : ''));
      flags.push(cf);
    }
    if (isTypesettingDemo(assessment) && mark !== 'P') {
      // Once the five are in, a demo is simply not needed: one chip, and no
      // "no gain" lecture about doing the work anyway.
      if (counted && counted.pCount.rating === 'P') {
        var nn = el('span', 'flag flag--also', 'not needed');
        nn.setAttribute('data-tip', counted.id + ' already has its ' + counted.pCount.proficient
          + ' 2/2 typesetting marks, so the Typesetting-only Demos are not needed.');
        return { flags: [nn], leverage: lv };
      }
      var of = el('span', 'flag flag--also', 'optional');
      of.setAttribute('data-tip', 'Only for typesetting, due 2 Dec on Gradescope. Submit one only '
        + 'if your regular writeups will not reach five 2/2 typesetting marks. A missing one costs '
        + 'nothing.');
      flags.push(of);
    }

    // One chip for all the other places this piece of work is graded, rather
    // than one per partner: the row is dense enough already.
    if (lv.partners.length) {
      var elsewhere = [];
      var detail = [];
      var anyOpen = false;
      lv.partners.forEach(function (partner) {
        partner.places.forEach(function (p) {
          if (elsewhere.indexOf(p.label) < 0) elsewhere.push(p.label);
        });
        if (partner.canHelp) anyOpen = true;
        detail.push('\u201c' + partner.name + '\u201d counts in '
          + partner.places.map(function (p) { return p.label + ', now ' + p.rating; }).join('; ')
          + (partner.canHelp ? ' \u2014 still worth doing' : ' \u2014 already maxed'));
      });
      if (elsewhere.length) {
        var pf = el('span', 'flag flag--also' + (anyOpen ? ' flag--also-open' : ''),
          'also ' + elsewhere.join(', '));
        pf.setAttribute('data-tip',
          'The same work is graded separately elsewhere. ' + detail.join('. ') + '.');
        flags.push(pf);
      }
    }

    if (lv.status === 'no-gain' && lv.axesLeft.length) {
      // Not spent at all: the work is still owed, just on LG 0's axis rather
      // than this one. Say which axis, because that is the actionable part.
      var owed = lv.axesLeft.join(' and ');
      var where = [];
      var markedBelow = false;
      lv.stillOwedTo.forEach(function (partner) {
        if (partner.rating) markedBelow = true;
        partner.places.forEach(function (p) {
          if (!p.atP && where.indexOf(p.label) < 0) where.push(p.label);
        });
      });
      var ax = el('span', 'flag flag--axis', 'only ' + owed);
      var tsCount = lv.axesLeft.indexOf('typesetting') >= 0 ? countedSubgoal() : null;
      ax.setAttribute('data-tip',
        'The content side of this is already at P, so the rating here cannot rise \u2014 but the '
        + 'same work is marked again for ' + owed + ' in LG 0'
        + (where.length ? ' (' + where.join(', ') + ', not yet at P)' : '') + '. '
        + (tsCount
          ? (markedBelow
            ? 'Its typesetting mark is below 2/2; a resubmission at 2/2 would be one of the '
            : 'A 2/2 typesetting mark on it would be one of the ')
            + tsCount.pCount.proficient + ' that ' + tsCount.id + ' needs (you have '
            + tsCount.pCount.have + ').'
          : 'You still have to do it and hand it in to earn that grade.'));
      flags.push(ax);
    } else if (lv.status === 'no-gain') {
      // "here" matters: the same work is often still owed on another row, and
      // a bare "no gain" reads as "skip this", which would be wrong.
      var note = el('span', 'flag flag--spent', lv.workCanHelp ? 'no gain here' : 'no gain');
      note.setAttribute('data-tip', noGainReason(assessment, lv)
        + (lv.workCanHelp ? ' The same work still counts elsewhere, see the \u201calso\u201d flag.' : '')
        + ' Do it anyway: the point of the work is the understanding it builds, and the later '
        + 'material assumes you have it. A grade that has stopped moving is not the same as '
        + 'work that has stopped mattering.');
      flags.push(note);
    }

    return { flags: flags, leverage: lv };
  }

  /**
   * Why a row can no longer move anything, accurately. Usually every subgoal
   * it counts in is at P; in LG 0 it can also be a subgoal held below P by
   * something this row cannot touch, and saying "already at P" there is false.
   */
  function noGainReason(assessment, lv) {
    var below = lv.places.filter(function (p) { return !p.atP; });
    if (!below.length) {
      return 'Every subgoal this counts in is already at P, so raising it changes nothing.';
    }
    return below.map(function (p) {
      var sg = results.goals[p.goalKey].subgoals[p.label];
      if (sg && sg.pCount && COUNTED_IDS.has(assessment.id)) {
        return p.label + ' already has its ' + sg.pCount.proficient + ' 2/2 '
          + sg.pCount.label + ' marks; what holds it at ' + sg.rating + ' is the rest of it.';
      }
      if (sg && sg.pCount) {
        return 'The code interviews already read ' + sg.ranked.rating + ', and under the '
          + 'second-lowest one more mark can neither lift nor lower that. ' + p.label
          + ' sits at ' + sg.rating + ' because of its ' + sg.pCount.label + ' count ('
          + sg.pCount.have + ' of ' + sg.pCount.proficient + ' at P).';
      }
      return 'Under the second-lowest, one more mark can neither lift nor lower ' + p.label
        + ', which sits at ' + p.rating + '.';
    }).join(' ');
  }

  function assessmentRow(assessment, opts) {
    var row = el('div', 'row');
    var rating = state.ratings[assessment.id] || null;
    if (rating) row.classList.add('row--rated');
    if (filterText && matchesFilter(assessment)) row.classList.add('row--match');

    var name = el('div', 'row__name');
    name.appendChild(document.createTextNode(assessment.name));
    var from = state.provenance[assessment.id];
    if (from && from.source) {
      var tag = el('span', 'row__from', from.source);
      tag.setAttribute('data-tip',
        'Imported from ' + from.source + ' ' + relativeTime(new Date(from.at).toISOString()) + '.');
      name.appendChild(tag);
    }

    var marks = (opts && opts.uncounted) ? { flags: [], leverage: null } : rowFlags(assessment);
    marks.flags.forEach(function (f) { name.appendChild(f); });
    if (marks.leverage) {
      if (hideSpent && isSpent(marks.leverage)) row.hidden = true;
      if (isSpent(marks.leverage) && marks.leverage.status === 'no-gain') {
        row.classList.add('row--spent');
      }
    }

    row.appendChild(name);

    if (isZyBooks(assessment) && !(opts && opts.uncounted)) {
      var wrap = el('div', 'rating-wrap');
      wrap.style.display = 'flex';
      wrap.style.alignItems = 'center';
      wrap.style.gap = '8px';

      var chip = el('b', chipClass(rating), rating || '–');
      var input = el('input', 'zy-input');
      /**
       * Deliberately a text box, not type="number".
       *
       * A number input reports value === '' for anything half-typed, so the
       * '.' in "9.5" read as "cleared", wiped the score and reset the rating
       * mid-keystroke. Plain text plus inputmode gives the same phone keypad
       * and lets a partial entry stay on screen while it is being typed.
       */
      input.type = 'text';
      input.inputMode = 'decimal';
      input.autocomplete = 'off';
      input.maxLength = 5;
      input.placeholder = '/10';
      input.value = state.zyScores[assessment.id] || '';
      input.dataset.focusKey = 'zy-' + assessment.id;
      input.setAttribute('aria-label', assessment.name + ', score out of 10');
      input.addEventListener('input', function () {
        var value = cleanZyEntry(input.value, state.zyScores[assessment.id] || '');
        // Put the cleaned text back only when it differs, so the caret stays
        // where the user left it on every ordinary keystroke.
        if (value !== input.value) input.value = value;
        if (value === '') {
          delete state.zyScores[assessment.id];
          state.ratings[assessment.id] = 'S';
        } else {
          state.zyScores[assessment.id] = value;
          state.ratings[assessment.id] = zyBooksScoreToRating(value);
        }
        markSetByHand(assessment.id);
        commit();
      });
      /**
       * "9." is fine to type but not to keep.
       *
       * Saved rather than committed: a trailing point does not change the
       * number, so nothing needs rescoring, and repainting from inside a blur
       * would hand focus straight back to the box being left.
       */
      input.addEventListener('blur', function () {
        var tidy = String(input.value).replace(/\.$/, '');
        if (tidy === input.value) return;
        input.value = tidy;
        if (tidy === '') delete state.zyScores[assessment.id];
        else state.zyScores[assessment.id] = tidy;
        save();
      });

      wrap.appendChild(el('span', 'row__zy', '0–10'));
      wrap.appendChild(input);
      wrap.appendChild(chip);
      row.appendChild(wrap);
    } else {
      var clearable = SECOND_LOWEST_IDS.has(assessment.id);
      row.appendChild(ratingControl(rating, clearable ? PDS_CLEARABLE : PDS_OPTIONS,
        function (value) {
          if (value === null) {
            // Back to unmarked, and forget where it came from, so a later
            // import can fill it in as if it had never been touched.
            delete state.ratings[assessment.id];
            delete state.provenance[assessment.id];
          } else {
            state.ratings[assessment.id] = value;
            markSetByHand(assessment.id);
          }
          commit();
        }, 'rate-' + assessment.id));
    }

    return row;
  }

  /**
   * Plain-English note for a second-lowest subgoal.
   *
   * The rule is the least intuitive thing in the course and the one students
   * most often read backwards: it is the second-lowest of the assessments
   * that have actually been graded, not of all of them. That means a couple
   * of clean marks hold the subgoal at P and the remaining dozen rows are not
   * a dozen hurdles. It also means exactly one weak mark is forgiven, and
   * knowing whether that forgiveness is still unspent is the actionable part.
   */
  function secondLowestNote(subgoal, scored) {
    var weak = subgoal.assessments.filter(function (id) {
      var r = state.ratings[id];
      return r === 'D' || r === 'S';
    }).length;

    var rule = 'Only the graded ones count, and this takes the second-lowest of those — '
      + 'one or two clean marks hold it at P, so you do not need all ' + scored.total + '.';

    var state_;
    if (scored.graded === 0) {
      state_ = ' Nothing is marked yet, so it counts as P for now; the first mark sets it.';
    } else if (weak === 0) {
      state_ = ' All ' + scored.graded + ' marked so far ' + (scored.graded === 1 ? 'is' : 'are')
        + ' at P, and one weak mark from here would still be forgiven.';
    } else if (weak === 1) {
      state_ = ' One mark is below P. That is the one this rule forgives, so a second would '
        + 'pull the subgoal down.';
    } else {
      state_ = ' ' + weak + ' marks are below P, which is why it reads ' + scored.rating
        + '. Only raising them changes it — a further good mark cannot.';
    }
    return rule + state_;
  }

  /**
   * Plain-English note for a subgoal that counts P grades (LG 0.3).
   *
   * The point of the policy is that a missing or weak writeup costs nothing,
   * so the note leads with that, then says how far along the count is and
   * what the code interviews -- still second-lowest -- are doing.
   */
  function countNote(scored) {
    var c = scored.pCount;
    var text = 'Typesetting is counted, not ranked: ' + c.proficient + ' marks at 2/2 make it P, '
      + c.developing + ' make D, fewer is S. Weak or missing marks cost nothing, so you do not '
      + 'need all ' + c.total + '.';

    if (c.have >= c.proficient) {
      text += ' You have ' + c.have + ', so typesetting is done.';
    } else {
      text += ' You have ' + c.have;
      text += c.have < c.developing
        ? ': ' + (c.developing - c.have) + ' more for D, ' + (c.proficient - c.have) + ' for P.'
        : ': ' + (c.proficient - c.have) + ' more for P.';
      text += ' Short of writeups? Submit a Typesetting-only Demo (due 2 Dec).';
    }

    if (scored.ranked.total) {
      text += ' The code interviews are still read second-lowest, and ' + scored.id
        + ' takes the lower of the two groups below.';
    }
    return text;
  }

  function subgoalBlock(goalKey, subgoalId, subgoal, scored) {
    var block = el('div', 'subgoal');

    var head = el('div', 'subgoal__head');
    head.appendChild(el('span', 'subgoal__code', subgoalId));
    head.appendChild(el('span', 'subgoal__name', subgoal.name));
    head.appendChild(Object.assign(el('b', chipClass(scored.rating), scored.rating), {}));
    if (scored.pCount) {
      var flag = el('span', 'subgoal__flag', 'counted');
      flag.setAttribute('data-tip', 'Typesetting marks are counted, not ranked: '
        + scored.pCount.proficient + ' at 2/2 for P, ' + scored.pCount.developing + ' for D.');
      head.appendChild(flag);
      if (policyNewsShowing()) head.appendChild(el('span', 'news-tag', 'new rule'));
      head.appendChild(el('span', 'subgoal__basis', scored.pCount.label + ' '
        + Math.min(scored.pCount.have, scored.pCount.proficient) + ' of '
        + scored.pCount.proficient + ' at P · interviews '
        + (scored.ranked.graded ? scored.ranked.rating : 'unmarked')));
    } else {
      if (scored.useSecondLowest) head.appendChild(el('span', 'subgoal__flag', 'second-lowest'));
      head.appendChild(el('span', 'subgoal__basis',
        scored.graded + ' of ' + scored.total + ' graded · ' + scored.basis));
    }
    block.appendChild(head);

    if (scored.pCount) {
      block.appendChild(el('p', 'subgoal__note', countNote(scored)));
    } else if (scored.useSecondLowest) {
      block.appendChild(el('p', 'subgoal__note', secondLowestNote(subgoal, scored)));
    }

    // A counted subgoal is two rules side by side; list each half under its
    // own label so the rows read against the right one.
    var groups = scored.pCount
      ? [
        { label: 'Code interviews · second-lowest · read '
          + (scored.ranked.graded ? scored.ranked.rating : 'P until marked'),
          ids: subgoal.assessments.filter(function (id) { return !COUNTED_IDS.has(id); }) },
        { label: 'Typesetting · ' + scored.pCount.have + ' of ' + scored.pCount.proficient
          + ' at 2/2 → ' + scored.pCount.rating,
          ids: subgoal.assessments.filter(function (id) { return COUNTED_IDS.has(id); }) },
      ]
      : [{ label: null, ids: subgoal.assessments }];
    groups.forEach(function (group) {
      if (!group.ids.length) return;
      if (group.label) block.appendChild(el('p', 'rows__label', group.label));
      var rows = el('div', 'rows');
      group.ids.forEach(function (id) {
        if (byId[id]) rows.appendChild(assessmentRow(byId[id]));
      });
      block.appendChild(rows);
    });
    return block;
  }

  function globalBlock(goalKey, goal, scored) {
    var block = el('div', 'subgoal');
    var head = el('div', 'subgoal__head');
    head.appendChild(el('span', 'subgoal__code', 'global'));
    head.appendChild(el('span', 'subgoal__name', 'Global assessments'));
    head.appendChild(el('b', chipClass(scored.rating), scored.rating));
    head.appendChild(el('span', 'subgoal__basis',
      scored.graded + ' of ' + scored.total + ' graded · ' + scored.basis));
    block.appendChild(head);

    var rows = el('div', 'rows');
    scored.ids.forEach(function (id) {
      if (byId[id]) rows.appendChild(assessmentRow(byId[id]));
    });
    block.appendChild(rows);
    return block;
  }

  function uncountedBlock() {
    var list = uncountedList();
    var block = el('div', 'uncounted');
    block.appendChild(el('p', 'uncounted__note',
      'These ' + list.length + ' assessments belong to no subgoal, so nothing you enter for them '
      + 'can change the grade. They are listed so you can see they exist and are not being '
      + 'overlooked. If one of them should count, ask your instructors which subgoal it belongs '
      + 'to.'));
    var rows = el('div', 'rows');
    list.forEach(function (assessment) {
      var row = el('div', 'row');
      row.appendChild(el('div', 'row__name', assessment.name));
      row.appendChild(el('span', 'row__zy', assessment.lgLabel || 'untagged'));
      rows.appendChild(row);
    });
    block.appendChild(rows);
    if (!state.countZyLG0 && ZY_LG0_ID !== null) {
      block.appendChild(el('p', 'uncounted__flag',
        'One of these looks like an oversight rather than a choice: for LG 1 through LG 8 the '
        + 'global assessment is that goal’s zyBooks and nothing else, but LG 0 has an empty global '
        + 'list even though zyBooks LG 0 exists. Scoring options below let you count it.'));
    }
    return block;
  }

  function goalCard(goalKey) {
    var goal = DATA.learningGoals[goalKey];
    var scored = results.goals[goalKey];
    var open = !!state.open[goalKey];

    var card = el('div', 'goal' + (open ? ' goal--open' : ''));
    card.id = 'goal-' + goalKey;

    var summary = el('button', 'goal__summary');
    summary.type = 'button';
    summary.setAttribute('aria-expanded', String(open));
    summary.setAttribute('aria-controls', 'goal-body-' + goalKey);
    summary.appendChild(el('span', 'goal__caret'));
    summary.appendChild(el('span', 'goal__code', 'LG ' + goalKey));
    summary.appendChild(el('span', 'goal__name', goal.name));
    summary.appendChild(el('span', 'goal__progress', scored.points + ' / 2 pts'));
    summary.appendChild(el('b', chipClass(scored.rating), scored.rating));
    summary.addEventListener('click', function () {
      state.open[goalKey] = !state.open[goalKey];
      renderGoals();
    });
    card.appendChild(summary);

    var body = el('div', 'goal__body');
    body.id = 'goal-body-' + goalKey;
    body.hidden = !open;
    if (open) {
      Object.keys(scored.subgoals).forEach(function (subgoalId) {
        body.appendChild(subgoalBlock(goalKey, subgoalId, goal.subgoals[subgoalId], scored.subgoals[subgoalId]));
      });
      if (scored.global.ids.length) {
        body.appendChild(globalBlock(goalKey, goal, scored.global));
      }
      if (goalKey === '0' && uncountedList().length) {
        body.appendChild(uncountedBlock());
      }
    }
    card.appendChild(body);
    return card;
  }

  function examsCard() {
    var open = !!state.open.exams;
    var card = el('div', 'goal' + (open ? ' goal--open' : ''));
    card.id = 'goal-exams';

    var summary = el('button', 'goal__summary');
    summary.type = 'button';
    summary.setAttribute('aria-expanded', String(open));
    summary.setAttribute('aria-controls', 'goal-body-exams');
    summary.appendChild(el('span', 'goal__caret'));
    summary.appendChild(el('span', 'goal__code', 'Exams'));
    summary.appendChild(el('span', 'goal__name', 'Three exams, four points each'));
    summary.appendChild(el('span', 'goal__progress', results.examPoints + ' / 12 pts'));
    summary.appendChild(el('b', chipClass(null), results.examPoints + ''));
    summary.addEventListener('click', function () {
      state.open.exams = !state.open.exams;
      renderGoals();
    });
    card.appendChild(summary);

    var body = el('div', 'goal__body');
    body.id = 'goal-body-exams';
    body.hidden = !open;
    if (open) {
      var block = el('div', 'subgoal');
      var rows = el('div', 'rows');
      EXAM_KEYS.forEach(function (key, idx) {
        var row = el('div', 'row');
        if (state.exams[key]) row.classList.add('row--rated');
        row.appendChild(el('div', 'row__name', 'Exam ' + (idx + 1)));
        row.appendChild(ratingControl(state.exams[key], EXAM_OPTIONS, function (value) {
          state.exams[key] = value;
          markSetByHand(key);
          commit();
        }, key));
        rows.appendChild(row);
      });
      block.appendChild(rows);
      body.appendChild(block);
    }
    card.appendChild(body);
    return card;
  }

  /**
   * Syllabus 6: up to 2 points on top of the 30 for demonstrating proficiency
   * with additional material. It is scored as a single P/D/S rating, with the
   * assessments that make it up named underneath.
   */
  function specialTopicsCard() {
    var open = !!state.open.special;
    var card = el('div', 'goal' + (open ? ' goal--open' : ''));
    card.id = 'goal-special';

    var summary = el('button', 'goal__summary');
    summary.type = 'button';
    summary.setAttribute('aria-expanded', String(open));
    summary.setAttribute('aria-controls', 'goal-body-special');
    summary.appendChild(el('span', 'goal__caret'));
    summary.appendChild(el('span', 'goal__code', 'Bonus'));
    summary.appendChild(el('span', 'goal__name', 'Special Topics — up to 2 points on top of the 30'));
    summary.appendChild(el('span', 'goal__progress', results.specialTopicsPoints + ' / 2 pts'));
    summary.appendChild(el('b', chipClass(state.specialTopics), state.specialTopics));
    summary.addEventListener('click', function () {
      state.open.special = !state.open.special;
      renderGoals();
    });
    card.appendChild(summary);

    var body = el('div', 'goal__body');
    body.id = 'goal-body-special';
    body.hidden = !open;
    if (open) {
      var block = el('div', 'subgoal');
      block.appendChild(el('p', 'subgoal__note',
        'Rated P, D or S like any other work, but added to your total rather than to a learning '
        + 'goal, so a perfect record plus Special Topics comes to 32. Anything at or above 30 is '
        + 'still an A+.'));
      var rows = el('div', 'rows');
      var row = el('div', 'row');
      row.appendChild(el('div', 'row__name', 'Special Topics rating'));
      row.appendChild(ratingControl(state.specialTopics, PDS_OPTIONS, function (value) {
        state.specialTopics = value;
        markSetByHand('specialTopics');
        commit();
      }, 'specialTopics'));
      rows.appendChild(row);
      SPECIAL_TOPICS.forEach(function (a) {
        var r = el('div', 'row');
        r.appendChild(el('div', 'row__name', a.name));
        r.appendChild(el('span', 'row__zy', 'covered by the rating above'));
        rows.appendChild(r);
      });
      block.appendChild(rows);
      body.appendChild(block);
    }
    card.appendChild(body);
    return card;
  }

  /** How many counted assessments can no longer move the grade. */
  function spentTally() {
    var spent = 0;
    var owed = 0;
    var ids = gradableIds();
    ids.forEach(function (id) {
      var lv = assessmentLeverage(id, RELATIONS, results, byId, state.ratings);
      if (isSpent(lv)) spent++;
      if (lv.status === 'no-gain' && lv.axesLeft.length) owed++;
    });
    return { spent: spent, owed: owed, total: ids.length };
  }

  function renderSpentNote() {
    var tally = spentTally();
    var node = $('#spent-note');
    node.textContent = '';
    $('#hide-spent').checked = hideSpent;
    if (!tally.spent) {
      node.textContent = 'Every assessment can still change your grade.';
      return;
    }
    node.append(
      Object.assign(el('b'), { textContent: tally.spent + ' of ' + tally.total }),
      ' can no longer raise your grade \u2014 either already at P, or every subgoal they '
      + 'count in is at P, and a subgoal cannot go higher.',
    );
    if (tally.owed) {
      node.append(' ' + tally.owed + ' more ' + (tally.owed === 1 ? 'is' : 'are')
        + ' counted out on content but still owed for typesetting or participation in LG 0, '
        + 'so ' + (tally.owed === 1 ? 'it is' : 'they are') + ' left in the list.');
    }
  }

  function renderGoals() {
    var host = $('#goal-list');
    host.textContent = '';
    var shown = 0;

    GOAL_KEYS.forEach(function (key) {
      if (!goalMatchesFilter(key)) return;
      host.appendChild(goalCard(key));
      shown++;
    });
    if (goalMatchesFilter('exams')) {
      host.appendChild(examsCard());
      shown++;
    }
    if (!filterText || 'special topics bonus'.indexOf(filterText) !== -1) {
      host.appendChild(specialTopicsCard());
      shown++;
    }

    if (shown === 0) {
      host.appendChild(el('p', 'empty-note', 'Nothing matches “' + filterText + '”.'));
    }

    renderSpentNote();
  }

  /* ------------------------------------------------------- render: rules -- */

  /* ---------------------------------------------------------------- sync -- */

  /**
   * Grades are pulled in by a bookmarklet the user runs on Canvas or
   * Gradescope. It cannot talk to this page directly -- different origin -- so
   * it either drops the scrape at /api/sync/<token> for this tab to collect,
   * or, when a Content-Security-Policy blocks that, opens this page with the
   * payload in the URL fragment. Fragments never reach a server, so that path
   * stays entirely on the machine.
   *
   * The token is a bearer secret. It is generated here, kept in localStorage,
   * and never sent anywhere except in the sync URL itself.
   */

  /**
   * Record that the user set this themselves.
   *
   * Their own word outranks a scrape, so it is stored at full strength and
   * stamped now -- the next import will not quietly undo it.
   */
  function markSetByHand(target) {
    state.provenance[target] = { source: 'you', at: Date.now(), strength: 2 };
  }

  function syncToken() {
    var token;
    try { token = localStorage.getItem(TOKEN_KEY); } catch (err) { token = null; }
    if (token && /^[A-Za-z0-9-]{16,64}$/.test(token)) return token;
    token = (window.crypto && window.crypto.randomUUID)
      ? window.crypto.randomUUID()
      : String(Date.now()) + '-' + Math.random().toString(36).slice(2, 14);
    try { localStorage.setItem(TOKEN_KEY, token); } catch (err) { /* ignore */ }
    return token;
  }

  function rotateToken() {
    try { localStorage.removeItem(TOKEN_KEY); } catch (err) { /* ignore */ }
    renderSync();
    toast('New sync link created. Reinstall your bookmarklet.');
  }

  /**
   * Merge a scraped payload in and note what came from where.
   *
   * Everything already held is passed back into `ingest`, including the
   * provenance map, so a Gradescope scrape cannot flatten a Canvas mark and a
   * replayed old payload cannot undo a newer one.
   */
  function applyScrape(payload, quiet) {
    var result = ingest(DATA, payload, {
      ratings: state.ratings,
      zyScores: state.zyScores,
      exams: state.exams,
      specialTopics: state.specialTopics,
      provenance: state.provenance,
      officialGoals: state.officialGoals,
    });

    state.ratings = result.ratings;
    state.zyScores = result.zyScores;
    state.exams = result.exams;
    state.provenance = result.provenance;
    state.officialGoals = result.officialGoals;
    if (result.specialTopics) state.specialTopics = result.specialTopics;
    seedRatings();

    var source = payload.source || 'unknown';
    state.syncs[source] = {
      at: new Date().toISOString(),
      rows: (payload.items || []).length,
      matched: result.matched.length,
      skipped: result.skipped.length,
      overruled: result.overruled.length,
      unmatched: result.unmatched.slice(0, 40).map(function (u) { return u.name; }),
    };

    commit();
    if (!quiet) {
      toast(result.matched.length
        ? 'Merged ' + result.matched.length + ' ' + plural(result.matched.length, 'grade')
          + ' from ' + source
        : 'Nothing new from ' + source + ' — what you already have is newer');
    }
    return result;
  }

  /** "Canvas", "Canvas and Gradescope", "Canvas, Gradescope and zyBooks". */
  function listNames(names) {
    if (names.length < 2) return names[0] || 'unknown';
    return names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1];
  }

  /**
   * Merge a run of scrapes and report on them together.
   *
   * The relay hands over everything waiting at once, so two sources can arrive
   * in a single collection. They are merged oldest-first and summarised in one
   * message rather than a stack of toasts that overwrite each other.
   */
  function applyScrapes(payloads) {
    if (payloads.length === 1) return applyScrape(payloads[0]);

    var matched = 0;
    var sources = [];
    payloads.forEach(function (payload) {
      var result = applyScrape(payload, true);
      matched += result.matched.length;
      var source = payload.source || 'unknown';
      if (sources.indexOf(source) === -1) sources.push(source);
    });

    toast(matched
      ? 'Merged ' + matched + ' ' + plural(matched, 'grade') + ' from ' + listNames(sources)
      : 'Nothing new from ' + listNames(sources) + ' — what you already have is newer');
  }

  /**
   * The scrapes in a relay response, oldest first.
   *
   * A response carries `payloads`; the newest scrape is also spread across the
   * top level for older tabs. Reading the list when it is there and falling
   * back to the flat shape keeps this tab working against either server.
   */
  function payloadsIn(body) {
    var list = (body && Array.isArray(body.payloads)) ? body.payloads : [body];
    return list.filter(function (p) { return p && Array.isArray(p.items); });
  }

  /** Collect anything waiting in the relay. Quiet when there is nothing. */
  function pollSync(announce) {
    return fetch(APP_BASE + '/api/sync/' + encodeURIComponent(syncToken()), { cache: 'no-store' })
      .then(function (res) {
        if (res.status === 404) {
          if (announce) toast('Nothing waiting. Run the bookmarklet on Canvas first.');
          return null;
        }
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (body) {
        var payloads = body ? payloadsIn(body) : [];
        if (payloads.length) applyScrapes(payloads);
        else if (announce && body) toast('That import held no grades.');
        return body;
      })
      .catch(function () {
        if (announce) toast('Could not reach the sync relay.');
        return null;
      });
  }

  /** The offline path: payload arrives in the URL fragment. */
  function consumeHashImport() {
    var m = String(location.hash || '').match(/[#&]import=([^&]+)/);
    if (!m) return false;
    history.replaceState(null, '', location.pathname + location.search);
    var body;
    try {
      body = JSON.parse(decodeURIComponent(escape(atob(decodeURIComponent(m[1])))));
    } catch (err) {
      toast('That import link was not readable.');
      return false;
    }
    var payloads = payloadsIn(body);
    if (!payloads.length) {
      toast('That import link held no grades.');
      return false;
    }
    applyScrapes(payloads);
    return true;
  }

  function relativeTime(iso) {
    var then = Date.parse(iso);
    if (!then) return 'just now';
    var mins = Math.round((Date.now() - then) / 60000);
    if (mins < 1) return 'just now';
    if (mins === 1) return '1 minute ago';
    if (mins < 60) return mins + ' minutes ago';
    var hours = Math.round(mins / 60);
    if (hours === 1) return '1 hour ago';
    if (hours < 24) return hours + ' hours ago';
    var days = Math.round(hours / 24);
    return days === 1 ? 'yesterday' : days + ' days ago';
  }

  function renderSync() {
    var token = syncToken();
    var link = $('#bookmarklet-link');
    link.setAttribute('href', buildBookmarklet(APP_BASE, token));

    // One line per source, because they are read at different times and cover
    // different ground: "last updated" is only meaningful per source.
    var status = $('#sync-status');
    status.textContent = '';
    var names = Object.keys(state.syncs).sort();
    if (!names.length) {
      status.textContent = 'No grades imported yet.';
      status.className = 'sync-status';
    } else {
      status.className = 'sync-status sync-status--done';
      var list = el('ul', 'sync-sources');
      names.forEach(function (name) {
        var info = state.syncs[name];
        var li = el('li');
        li.append(
          Object.assign(el('b'), { textContent: name }),
          ' \u00b7 ' + relativeTime(info.at)
            + ' \u00b7 ' + info.matched + ' of ' + info.rows + ' rows applied',
        );
        var notes = [];
        if (info.skipped) notes.push(info.skipped + ' not marked yet');
        if (info.overruled) notes.push(info.overruled + ' already covered');
        if (notes.length) li.appendChild(el('span', 'sync-sources__note', ' (' + notes.join(', ') + ')'));
        list.appendChild(li);
      });
      status.appendChild(list);

      var counted = 0;
      Object.keys(state.provenance).forEach(function (key) {
        if (state.provenance[key] && state.provenance[key].strength >= 2) counted++;
      });
      status.appendChild(el('p', 'sync-sources__total',
        counted + ' ' + plural(counted, 'grade') + ' now come from an import; '
        + 'the rest are still at S or set by hand.'));
    }

    // Canvas records an official rating per learning goal. When one is filled
    // in, say so -- and say loudly if it disagrees with what this derived.
    var official = $('#sync-official');
    official.textContent = '';
    var goals = state.officialGoals || {};
    var keys = Object.keys(goals);
    if (keys.length) {
      var agree = [];
      var differ = [];
      keys.sort().forEach(function (key) {
        var mine = results.goals[key] && results.goals[key].rating;
        if (goals[key] === mine) {
          agree.push('LG ' + key);
        } else {
          differ.push('LG ' + key + ' (Canvas ' + goals[key] + ', here ' + mine + ')');
        }
      });
      official.className = differ.length ? 'sync-official sync-official--differs' : 'sync-official';
      official.textContent = differ.length
        ? 'Your instructors have recorded a rating that differs from what this works out: '
          + differ.join(', ') + '. Those Canvas rows are filled in by hand from time to time, so '
          + 'they can lag behind recent grades and the new typesetting rule; if a difference '
          + 'lasts, ask them about it.'
        : 'Matches the ratings your instructors recorded for ' + agree.length + ' '
          + plural(agree.length, 'goal') + '.';
    }

    var unmatched = $('#sync-unmatched');
    unmatched.textContent = '';
    var seenUnmatched = {};
    Object.keys(state.syncs).forEach(function (src) {
      (state.syncs[src].unmatched || []).forEach(function (n) { seenUnmatched[n] = src; });
    });
    var names2 = Object.keys(seenUnmatched);
    if (names2.length) {
      var sum = el('summary', '', names2.length + ' ' + plural(names2.length, 'row')
        + ' did not match a course assessment');
      var det = el('details', 'sync-unmatched__details');
      det.appendChild(sum);
      var ul = el('ul');
      names2.forEach(function (n) { ul.appendChild(el('li', '', n + ' (' + seenUnmatched[n] + ')')); });
      det.appendChild(ul);
      det.appendChild(el('p', 'sync-unmatched__hint',
        'These are usually assignments outside the grade scheme. If one of them '
        + 'should have counted, the matching rules are in js/ingest.js.'));
      unmatched.appendChild(det);
    }
  }

  var pollTimer = null;
  function startPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(function () {
      if (document.visibilityState === 'visible') pollSync(false);
    }, SYNC_POLL_MS);
  }

  /* ---------------------------------------------------------- repainting -- */

  /**
   * Repaint, putting the keyboard back where it was.
   *
   * Every edit rebuilds the list from scratch, which is what keeps the UI and
   * the engine from drifting apart -- but it also destroys the element being
   * typed into, so a score box lost focus after each digit and "9.5" could
   * not be entered at all. Controls carry a stable data-focus-key, and the
   * one that had focus is found again and restored, caret included.
   */
  function repaint() {
    var active = document.activeElement;
    var key = (active && active.dataset) ? active.dataset.focusKey : null;
    var caret = null;
    if (key && typeof active.selectionStart === 'number') {
      caret = [active.selectionStart, active.selectionEnd];
    }

    score();
    renderSummary();
    renderLadder();
    renderLadderLegend();
    renderBreakdown();
    renderBlockers();
    renderGoals();
    renderSync();

    if (!key) return;
    var again = document.querySelector('[data-focus-key="' + key + '"]');
    if (!again || again === active) return;
    again.focus({ preventScroll: true });
    if (caret && typeof again.setSelectionRange === 'function') {
      try { again.setSelectionRange(caret[0], caret[1]); } catch (err) { /* not text */ }
    }
  }

  function commit() {
    save();
    repaint();
  }

  /* --------------------------------------------------------- file in/out -- */

  function exportFile() {
    var payload = {
      version: FILE_VERSION,
      savedAt: new Date().toISOString(),
      course: 'CSE 2407',
      ratings: state.ratings,
      zyScores: state.zyScores,
      exams: state.exams,
      specialTopics: state.specialTopics,
      provenance: state.provenance,
      officialGoals: state.officialGoals,
      syncs: state.syncs,
      snapshot: {
        lgPoints: results.lgPoints,
        examPoints: results.examPoints,
        totalPoints: results.totalPoints,
        letterGrade: results.letterGrade,
      },
    };
    var blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var link = el('a');
    link.href = url;
    link.download = 'cse2407-grades-' + new Date().toISOString().slice(0, 10) + '.json';
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    toast('Saved to your downloads');
  }

  function importFile(event) {
    var file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (!file) return;

    var reader = new FileReader();
    reader.onload = function () {
      var payload;
      try {
        payload = JSON.parse(reader.result);
      } catch (err) {
        toast('That file is not valid JSON');
        return;
      }
      try {
        var dropped = countDropped(payload);
        adopt(payload);
        commit();
        var kept = Object.keys(state.ratings).length;
        toast(dropped
          ? 'Loaded ' + kept + ' grades, skipped ' + dropped + ' the app did not recognise'
          : 'Loaded ' + kept + ' ' + plural(kept, 'grade'));
      } catch (err) {
        toast('That file does not hold CSE 2407 grades');
      }
    };
    reader.onerror = function () { toast('Could not read that file'); };
    reader.readAsText(file);
  }

  function resetAll() {
    if (!window.confirm('Reset every grade back to S? This cannot be undone.')) return;
    state.ratings = {};
    state.zyScores = {};
    state.exams = { exam1: null, exam2: null, exam3: null };
    state.specialTopics = null;
    state.provenance = {};
    state.officialGoals = {};
    state.syncs = {};
    seedRatings();
    commit();
    toast('Reset to S');
  }

  /* ---------------------------------------------------------------- wire -- */

  function wire() {
    $('#theme-btn').addEventListener('click', cycleTheme);
    $('#export-btn').addEventListener('click', exportFile);
    $('#import-btn').addEventListener('click', function () { $('#file-input').click(); });
    $('#file-input').addEventListener('change', importFile);
    $('#reset-btn').addEventListener('click', resetAll);

    $('#sync-check-btn').addEventListener('click', function () { pollSync(true); });
    $('#sync-rotate-btn').addEventListener('click', function () {
      if (window.confirm('Create a new sync link? Your old bookmarklet will stop working.')) {
        rotateToken();
      }
    });
    $('#bookmarklet-link').addEventListener('click', function (event) {
      event.preventDefault();
      toast('Drag this button to your bookmarks bar — clicking it here does nothing.');
    });

    var filterTimer = null;
    $('#filter-input').addEventListener('input', function (event) {
      var value = event.target.value.trim().toLowerCase();
      clearTimeout(filterTimer);
      filterTimer = setTimeout(function () {
        filterText = value;
        if (filterText) {
          GOAL_KEYS.forEach(function (key) { if (goalMatchesFilter(key)) state.open[key] = true; });
        }
        renderGoals();
      }, 120);
    });

    $('#hide-spent').addEventListener('change', function (event) {
      hideSpent = event.target.checked;
      renderGoals();
    });

    $('#expand-btn').addEventListener('click', function () {
      GOAL_KEYS.forEach(function (key) { state.open[key] = true; });
      state.open.exams = true;
      renderGoals();
    });
    $('#collapse-btn').addEventListener('click', function () {
      state.open = {};
      renderGoals();
    });
  }

  function start() {
    applyTheme(document.documentElement.dataset.theme || 'auto');
    restore();
    seedRatings();
    revealPolicyNews();
    wire();
    repaint();
    if (!consumeHashImport()) pollSync(false);
    // A fragment-only navigation does not reload the document, so a second
    // handoff into an already-open tab has to be caught here.
    window.addEventListener('hashchange', consumeHashImport);
    startPolling();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
