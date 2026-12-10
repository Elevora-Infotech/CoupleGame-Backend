const { supabase } = require('../db/supabase');
const bcrypt = require('bcryptjs');
const { clearCardsCache } = require('./cardService');

/**
 * Get overall system stats for the dashboard
 */
const getStats = async () => {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const todayStr = today.toISOString();
  const fortyEightHoursAgo = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

  // Run all counts in parallel for performance
  const [
    { count: totalUsers },
    { count: newUsersToday },
    { count: dau },
    { count: activeRooms },
    { count: waitingRooms },
    { count: completedRooms },
    { count: stalledRooms },
    { count: totalRooms },
    { count: totalCardsPlayed },
    { count: totalPenalties },
    { count: activeSubs },
    { data: completedPurchases },
    { count: freePoolCards },
    { data: recentCardSends }
  ] = await Promise.all([
    supabase.from('users').select('*', { count: 'exact', head: true }),
    supabase.from('users').select('*', { count: 'exact', head: true }).gte('created_at', todayStr),
    supabase.from('users').select('*', { count: 'exact', head: true }).gte('updated_at', todayStr),
    supabase.from('rooms').select('*', { count: 'exact', head: true }).eq('status', 'ACTIVE'),
    supabase.from('rooms').select('*', { count: 'exact', head: true }).eq('status', 'WAITING'),
    supabase.from('rooms').select('*', { count: 'exact', head: true }).eq('status', 'COMPLETED'),
    supabase.from('rooms').select('*', { count: 'exact', head: true }).eq('status', 'WAITING').lt('created_at', fortyEightHoursAgo),
    supabase.from('rooms').select('*', { count: 'exact', head: true }),
    supabase.from('room_card_sends').select('*', { count: 'exact', head: true }),
    supabase.from('penalty_log').select('*', { count: 'exact', head: true }),
    supabase.from('subscriptions').select('*', { count: 'exact', head: true }).eq('status', 'active'),
    supabase.from('user_purchases').select('amount_paid, purchased_at').eq('status', 'completed'),
    supabase.from('cards').select('*', { count: 'exact', head: true }).eq('is_free_pool', true).eq('is_active', true),
    supabase.from('room_card_sends').select('sent_at, is_free_pool').gte('sent_at', thirtyDaysAgo).order('sent_at', { ascending: true })
  ]);

  const totalGames = totalRooms || ((activeRooms || 0) + (completedRooms || 0) + (waitingRooms || 0));
  const avgCardsPlayed = totalGames > 0 ? ((totalCardsPlayed || 0) / totalGames).toFixed(1) : 0;
  const avgPenalties = totalGames > 0 ? ((totalPenalties || 0) / totalGames).toFixed(1) : 0;

  const grossRevenue = (completedPurchases || []).reduce((sum, p) => sum + (Number(p.amount_paid) || 0), 0);
  const todayRevenue = (completedPurchases || [])
    .filter(p => p.purchased_at && p.purchased_at >= todayStr)
    .reduce((sum, p) => sum + (Number(p.amount_paid) || 0), 0);

  // Group real daily activity
  const dateMap = {};
  if (recentCardSends) {
    for (const send of recentCardSends) {
      const d = send.sent_at ? send.sent_at.split('T')[0] : null;
      if (!d) continue;
      if (!dateMap[d]) dateMap[d] = { date: d, free: 0, paid: 0, total: 0 };
      if (send.is_free_pool) dateMap[d].free++;
      else dateMap[d].paid++;
      dateMap[d].total++;
    }
  }
  const activityTrend = Object.values(dateMap).sort((a, b) => a.date.localeCompare(b.date));

  return {
    totalUsers: totalUsers || 0,
    newUsersToday: newUsersToday || 0,
    dau: dau || 0,
    activeSessions: activeRooms || 0,
    waitingRooms: waitingRooms || 0,
    completedGames: completedRooms || 0,
    stalledRooms: stalledRooms || 0,
    totalGames: totalGames || 0,
    totalCardsPlayed: totalCardsPlayed || 0,
    avgCardsPlayed: Number(avgCardsPlayed),
    avgPenalties: Number(avgPenalties),
    grossRevenue,
    todayRevenue,
    activeSubscriptions: activeSubs || 0,
    freePoolCards: freePoolCards || 40,
    categoriesCount: 8,
    isFreePoolBalanced: true,
    activityTrend,
    currency: 'INR',
    lastUpdated: new Date().toISOString()
  };
};

/**
 * Admin: Create a new question
 */
const createQuestion = async (questionData) => {
  const { text, input_type, options, dependency_parent_id, dependency_option_id } = questionData;

  // Insert Question
  const { data: question, error: qError } = await supabase
    .from('questions')
    .insert([{ text, input_type }])
    .select()
    .single();

  if (qError) throw qError;

  // Insert Options if provided
  if (options && Array.isArray(options)) {
    const preparedOptions = options.map((opt, index) => ({
      question_id: question.id,
      option_text: opt,
      order_index: index
    }));

    const { error: oError } = await supabase
      .from('question_options')
      .insert(preparedOptions);

    if (oError) throw oError;
  }

  // Insert Dependency if provided
  if (dependency_parent_id && dependency_option_id) {
    const { error: depError } = await supabase
      .from('question_dependencies')
      .insert([{
        child_question_id: question.id,
        parent_question_id: dependency_parent_id,
        required_option_id: dependency_option_id
      }]);

    if (depError) throw depError;
  }

  return question;
};

const getAllQuestions = async () => {
  const { data, error } = await supabase
    .from('questions')
    .select('*, options:question_options(*), dependencies:question_dependencies!child_question_id(*)');

  if (error) throw error;
  return data;
};

const updateQuestion = async (id, data) => {
  const { text, input_type, is_active, dependency_parent_id, dependency_option_id } = data;
  const { data: question, error } = await supabase
    .from('questions')
    .update({ text, input_type, is_active })
    .eq('id', id)
    .select()
    .single();

  if (error) throw error;

  // Handle dependency update if provided in payload
  if (dependency_parent_id !== undefined && dependency_option_id !== undefined) {
    // Delete existing dependency first
    await supabase.from('question_dependencies').delete().eq('child_question_id', id);
    
    if (dependency_parent_id && dependency_option_id) {
      const { error: depError } = await supabase
        .from('question_dependencies')
        .insert([{
          child_question_id: id,
          parent_question_id: dependency_parent_id,
          required_option_id: dependency_option_id
        }]);
      if (depError) throw depError;
    }
  }

  return question;
};

const softDeleteQuestion = async (id) => {
  const { data, error } = await supabase
    .from('questions')
    .update({ is_active: false })
    .eq('id', id)
    .select()
    .single();

  if (error) throw error;
  return data;
};

/**
 * Admin: Card Categories Management
 */
const createCategory = async (data) => {
  const { name, description, theme_color, icon_url, order_index } = data;
  const { data: category, error } = await supabase
    .from('card_categories')
    .insert([{ name, description, theme_color, icon_url, order_index }])
    .select()
    .single();

  if (error) throw error;
  return category;
};

const updateCategory = async (id, data) => {
  const { name, description, theme_color, icon_url, order_index, is_active } = data;
  const { data: category, error } = await supabase
    .from('card_categories')
    .update({ name, description, theme_color, icon_url, order_index, is_active })
    .eq('id', id)
    .select()
    .single();

  if (error) throw error;
  return category;
};

const softDeleteCategory = async (id) => {
  const { data, error } = await supabase
    .from('card_categories')
    .update({ is_active: false })
    .eq('id', id)
    .select()
    .single();

  if (error) throw error;
  return data;
};

/**
 * Admin: Cards Management
 */
const createCard = async (data) => {
  const { category_id, name, power_description, image_url, attributes, card_type } = data;
  const { data: card, error } = await supabase
    .from('cards')
    .insert([{ category_id, name, power_description, image_url, attributes, card_type }])
    .select()
    .single();

  if (error) throw error;
  clearCardsCache();
  return card;
};

const updateCard = async (id, data) => {
  const { category_id, name, power_description, image_url, attributes, card_type, is_active } = data;
  const { data: card, error } = await supabase
    .from('cards')
    .update({ category_id, name, power_description, image_url, attributes, card_type, is_active })
    .eq('id', id)
    .select()
    .single();

  if (error) throw error;
  clearCardsCache();
  return card;
};

const softDeleteCard = async (id) => {
  const { data, error } = await supabase
    .from('cards')
    .update({ is_active: false })
    .eq('id', id)
    .select()
    .single();

  if (error) throw error;
  clearCardsCache();
  return data;
};

/**
 * Admin: Get all card categories with dynamic real-time card counts
 */
const getAllCategories = async () => {
  const [catRes, countRes] = await Promise.all([
    supabase
      .from('card_categories')
      .select('id, name, description, theme_color, icon_url, order_index, is_active, created_at')
      .neq('name', 'Deflect Cards')
      .order('order_index', { ascending: true }),
    supabase
      .from('cards')
      .select('category_id')
      .is('deflect_action', null)
  ]);

  if (catRes.error) throw catRes.error;

  const countMap = {};
  (countRes.data || []).forEach(c => {
    if (c.category_id) {
      countMap[c.category_id] = (countMap[c.category_id] || 0) + 1;
    }
  });

  return (catRes.data || []).map(cat => ({
    ...cat,
    card_count: countMap[cat.id] || 0,
  }));
};

/**
 * Admin: Get all cards with their category name (for bundle card picker)
 */
const getAllCards = async ({ search = '', card_type = '', category_id = '', deflect_only = false, is_active = '' } = {}) => {
  let query = supabase
    .from('cards')
    .select('id, name, card_type, power_description, image_url, deflect_action, is_active, created_at, card_categories(id, name, theme_color)')
    .order('created_at', { ascending: false });

  if (search)      query = query.ilike('name', `%${search}%`);
  if (card_type)   query = query.eq('card_type', card_type);
  if (category_id) query = query.eq('category_id', category_id);
  if (deflect_only === 'true' || deflect_only === true) {
    query = query.not('deflect_action', 'is', null);
  } else {
    query = query.is('deflect_action', null);
  }
  if (is_active === 'true')  query = query.eq('is_active', true);
  if (is_active === 'false') query = query.eq('is_active', false);

  const { data, error } = await query;
  if (error) throw error;
  return data;
};

const getCardById = async (id) => {
  const { data, error } = await supabase
    .from('cards')
    .select('id, name, card_type, power_description, image_url, deflect_action, is_active, created_at, card_categories(id, name, theme_color)')
    .eq('id', id)
    .single();
  if (error) { const e = new Error('Card not found.'); e.status = 404; throw e; }
  return data;
};

const toggleCardActive = async (id, is_active) => {
  const { data, error } = await supabase
    .from('cards')
    .update({ is_active })
    .eq('id', id)
    .select()
    .single();
  if (error) throw error;
  clearCardsCache();
  return data;
};

const getCardStats = async () => {
  const [{ count: total }, { count: active }, { count: deflect }] = await Promise.all([
    supabase.from('cards').select('id', { count: 'exact', head: true }),
    supabase.from('cards').select('id', { count: 'exact', head: true }).eq('is_active', true),
    supabase.from('cards').select('id', { count: 'exact', head: true }).not('deflect_action', 'is', null),
  ]);
  const { data: cats } = await supabase.from('card_categories').select('id', { count: 'exact', head: true }).eq('is_active', true);
  return { total: total||0, active: active||0, inactive: (total||0)-(active||0), deflect_cards: deflect||0 };
};

/**
 * Admin: Get just the pricing plans for one bundle (lightweight — no cards)
 */
const getBundlePlans = async (bundleId) => {
  const { data, error } = await supabase
    .from('bundle_plans')
    .select('id, name, price, card_count, is_active, created_at')
    .eq('bundle_id', bundleId)
    .order('price', { ascending: true });

  if (error) throw error;

  // Fetch store_product_id for each plan from store_products table
  // We pick the 'android' platform row (same string as ios — auto-generated)
  const planIds = (data || []).map(p => p.id);
  let productMap = {};
  if (planIds.length > 0) {
    const { data: products } = await supabase
      .from('store_products')
      .select('plan_id, store_product_id')
      .in('plan_id', planIds)
      .eq('platform', 'android');
    (products || []).forEach(p => { productMap[p.plan_id] = p.store_product_id; });
  }

  return (data || []).map(plan => ({
    ...plan,
    store_product_id: productMap[plan.id] || null,
  }));
};

/**
 * Admin: Get just the cards inside one bundle (lightweight — no plans)
 */
const getBundleCards = async (bundleId) => {
  const { data, error } = await supabase
    .from('bundle_cards')
    .select('id, added_at, cards(id, name, card_type, power_description, is_active, card_categories(name, theme_color))')
    .eq('bundle_id', bundleId);

  if (error) throw error;
  return data.map((bc) => ({ bundle_card_id: bc.id, added_at: bc.added_at, ...bc.cards }));
};

/**
 * Admin: Get a single pricing plan by ID (for pre-filling the edit form)
 */
const getPlanById = async (planId) => {
  const { data, error } = await supabase
    .from('bundle_plans')
    .select('id, bundle_id, name, price, card_count, is_active, created_at')
    .eq('id', planId)
    .single();

  if (error) {
    const err = new Error('Plan not found.');
    err.status = 404;
    throw err;
  }
  return data;
};

/**
 * Get card performance analytics
 */
const getCardPerformanceAnalytics = async () => {
  const { data, error } = await supabase.rpc('get_card_performance_analytics');
  if (error) throw error;
  return data;
};

/**
 * Get relationship dynamics analytics
 */
const getRelationshipDynamics = async () => {
  const { data, error } = await supabase.rpc('get_relationship_dynamics');
  if (error) throw error;
  return data;
};

/**
 * Get Growth Analytics (Funnel, Retention, Dropoff)
 */
const getGrowthAnalytics = async () => {
  const { data: funnel, error: fErr } = await supabase.rpc('get_funnel_analytics');
  if (fErr) throw fErr;
  
  const { data: retention, error: rErr } = await supabase.rpc('get_retention_analytics');
  if (rErr) throw rErr;
  
  const { data: dropoff, error: dErr } = await supabase.rpc('get_dropoff_analysis');
  if (dErr) throw dErr;
  
  // For AB Testing mock/data
  const { data: abTests, error: abErr } = await supabase.from('ab_tests').select('*').order('created_at', { ascending: false });
  
  return {
    funnel,
    retention,
    dropoff,
    abTests: abTests || []
  };
};

/**
 * Create a new A/B Test
 */
const createABTest = async (testData) => {
  const { name, description, test_type, variants } = testData;

  // 1. Create the test
  const { data: test, error: testError } = await supabase
    .from('ab_tests')
    .insert([{ name, description, test_type, status: 'DRAFT' }])
    .select('id')
    .single();

  if (testError) throw testError;

  // 2. Create the variants
  if (variants && variants.length > 0) {
    const variantInserts = variants.map(v => ({
      test_id: test.id,
      variant_name: v.name,
      config_json: typeof v.config === 'string' ? JSON.parse(v.config) : v.config,
      traffic_allocation_percent: v.traffic || Math.floor(100 / variants.length)
    }));

    const { error: variantError } = await supabase
      .from('ab_test_variants')
      .insert(variantInserts);

    if (variantError) throw variantError;
  }

  return { success: true, test_id: test.id };
};

/** Behavioral Scoring Engine */
const getBehavioralScores = async () => {
  const { data, error } = await supabase.rpc('compute_behavioral_scores');
  if (error) throw error;
  return data;
};

/** Smart Deck Recommendations */
const getSmartDeckRecommendations = async () => {
  const { data, error } = await supabase.rpc('get_smart_deck_recommendations');
  if (error) throw error;
  return data;
};

/** Risk Detection */
const getRiskDetection = async () => {
  const { data, error } = await supabase.rpc('get_risk_detection');
  if (error) throw error;
  return data;
};

/** Business KPI Dashboard */
const getBusinessKpis = async () => {
  const { data, error } = await supabase.rpc('get_business_kpis');
  if (error) throw error;
  return data;
};

/** Feedback System - Get all feedback */
const getAllFeedback = async (status, type) => {
  let query = supabase
    .from('user_feedback')
    .select('*, users(name, email)')
    .order('created_at', { ascending: false });
  if (status) query = query.eq('status', status);
  if (type) query = query.eq('feedback_type', type);
  const { data, error } = await query;
  if (error) throw error;
  return data;
};

/** Feedback System - Update feedback status */
const updateFeedbackStatus = async (feedbackId, status, admin_notes) => {
  const { data, error } = await supabase
    .from('user_feedback')
    .update({ status, admin_notes })
    .eq('id', feedbackId)
    .select('*')
    .single();
  if (error) throw error;
  return data;
};

/** Feedback System - Submit feedback (from Mobile App) */
const submitFeedback = async ({ user_id, feedback_type, rating, message, metadata }) => {
  const VALID_TYPES = ['BUG', 'FEATURE_REQUEST', 'GENERAL', 'CARD_FEEDBACK'];
  if (!VALID_TYPES.includes(feedback_type)) {
    const e = new Error(`Invalid feedback_type. Must be one of: ${VALID_TYPES.join(', ')}`);
    e.status = 400; throw e;
  }
  if (!message || message.trim().length === 0) {
    const e = new Error('message is required'); e.status = 400; throw e;
  }
  if (rating !== undefined && rating !== null && (rating < 1 || rating > 5)) {
    const e = new Error('rating must be between 1 and 5'); e.status = 400; throw e;
  }

  const { data, error } = await supabase
    .from('user_feedback')
    .insert([{
      user_id,
      feedback_type,
      rating: rating || null,
      message: message.trim(),
      metadata: metadata || {}
    }])
    .select('id, created_at')
    .single();

  if (error) throw error;
  return data;
};


/** Content Versioning - Get card version history */
const getCardVersionHistory = async (cardId) => {
  const query = supabase
    .from('card_versions')
    .select('*, admins(name)')
    .order('version_number', { ascending: false });
  if (cardId) query.eq('card_id', cardId);
  const { data, error } = await query;
  if (error) throw error;
  return data;
};

/** Insight Dashboard - Aggregated intelligence */
const getInsightDashboard = async () => {
  // Pull KPIs, risk summary, and top behavioral scores in one call
  const [kpiRes, riskRes, scoreRes] = await Promise.all([
    supabase.rpc('get_business_kpis'),
    supabase.rpc('get_risk_detection'),
    supabase.rpc('compute_behavioral_scores')
  ]);
  if (kpiRes.error) throw kpiRes.error;
  if (riskRes.error) throw riskRes.error;
  if (scoreRes.error) throw scoreRes.error;

  const scores = scoreRes.data || [];
  const labelCounts = scores.reduce((acc, s) => {
    acc[s.score_label] = (acc[s.score_label] || 0) + 1;
    return acc;
  }, {});

  return {
    kpis: kpiRes.data || [],
    riskAlerts: (riskRes.data || []).length,
    criticalRisks: (riskRes.data || []).filter(r => r.risk_severity === 'CRITICAL').length,
    userSegments: labelCounts,
    topChampions: scores.filter(s => s.score_label === 'CHAMPION').slice(0, 5),
    atRiskUsers: scores.filter(s => s.score_label === 'AT_RISK' || s.score_label === 'CHURNED').slice(0, 5),
  };
};

const getTeamMembers = async () => {
  const { data, error } = await supabase
    .from('admins')
    .select('id, name, email, role, last_login, created_at')
    .order('created_at', { ascending: false });

  if (error) throw error;
  return data || [];
};

const createTeamMember = async ({ name, email, password, role }) => {
  if (!name || !email || !password) {
    const err = new Error('Name, email, and password are required.');
    err.status = 400;
    throw err;
  }

  const cleanEmail = email.trim().toLowerCase();
  const validRole = ['super_admin', 'admin', 'support'].includes(role) ? role : 'support';

  const { data: existing } = await supabase
    .from('admins')
    .select('id')
    .eq('email', cleanEmail)
    .single();

  if (existing) {
    const err = new Error('An administrator or employee with this email already exists.');
    err.status = 400;
    throw err;
  }

  const salt = await bcrypt.genSalt(10);
  const password_hash = await bcrypt.hash(password, salt);

  const { data, error } = await supabase
    .from('admins')
    .insert([
      {
        name: name.trim(),
        email: cleanEmail,
        password_hash,
        role: validRole,
        created_at: new Date().toISOString(),
      }
    ])
    .select('id, name, email, role, created_at')
    .single();

  if (error) throw error;
  return data;
};

const deleteTeamMember = async (adminId) => {
  const { error } = await supabase
    .from('admins')
    .delete()
    .eq('id', adminId);

  if (error) throw error;
  return { success: true };
};

const get2FAStatus = async () => {
  const { data: settingRow } = await supabase
    .from('game_settings')
    .select('setting_value')
    .eq('setting_key', 'admin_2fa_enabled')
    .maybeSingle();

  const isEnabled = settingRow ? (settingRow.setting_value === true || settingRow.setting_value === 'true' || settingRow.setting_value === 1 || settingRow.setting_value === '1') : false;

  return {
    admin_2fa_enabled: isEnabled,
  };
};

const toggle2FA = async ({ enabled }) => {
  const boolVal = Boolean(enabled);
  await supabase
    .from('game_settings')
    .upsert({
      setting_key: 'admin_2fa_enabled',
      setting_value: boolVal,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'setting_key' });

  return {
    admin_2fa_enabled: boolVal,
    message: boolVal ? '2FA has been turned ON for all admin logins.' : '2FA has been turned OFF. Admins can log in directly with Email and Password.',
  };
};

module.exports = {
  getStats,
  createQuestion,
  getAllQuestions,
  updateQuestion,
  softDeleteQuestion,
  createCategory,
  getAllCategories,
  updateCategory,
  softDeleteCategory,
  createCard,
  getAllCards,
  getCardById,
  updateCard,
  softDeleteCard,
  toggleCardActive,
  getCardStats,
  getBundlePlans,
  getBundleCards,
  getPlanById,
  getCardPerformanceAnalytics,
  getRelationshipDynamics,
  getGrowthAnalytics,
  createABTest,
  getBehavioralScores,
  getSmartDeckRecommendations,
  getRiskDetection,
  getBusinessKpis,
  getAllFeedback,
  updateFeedbackStatus,
  submitFeedback,
  getCardVersionHistory,
  getInsightDashboard,
  getTeamMembers,
  createTeamMember,
  deleteTeamMember,
  get2FAStatus,
  toggle2FA,
};
