import { supabase } from "../config/supabase.js";
import { AppError } from "../utils/appError.js";

export async function listCategories(_req, res) {
  const { data, error } = await supabase.from("categories")
    .select("id,name").order("name", { ascending: true });

  if (error) throw new AppError(500, "Could not retrieve categories.");
  res.json({ success: true, data });
}

export async function createCategory(req, res) {
  const name = req.validatedBody.name.trim();
  const { data, error } = await supabase.from("categories")
    .insert({ name }).select("id,name").single();

  if (error?.code === "23505") throw new AppError(409, "Category already exists.");
  if (error) throw new AppError(400, "Could not create category.");
  res.status(201).json({ success: true, data });
}


export async function deleteCategory(req, res) {
  const categoryId = req.params.id;
  const { data: category, error: categoryError } = await supabase
    .from("categories")
    .select("id,name")
    .eq("id", categoryId)
    .maybeSingle();

  if (categoryError) throw new AppError(500, "Could not retrieve category.");
  if (!category) throw new AppError(404, "Category not found.");

  const { count, error: productsError } = await supabase
    .from("products")
    .select("id", { count: "exact", head: true })
    .eq("category_id", category.id);

  if (productsError) throw new AppError(500, "Could not check products assigned to this category.");
  if ((count || 0) > 0) {
    throw new AppError(409, "This category is assigned to one or more products. Reassign those products before deleting the category.");
  }

  const { data, error } = await supabase
    .from("categories")
    .delete()
    .eq("id", category.id)
    .select("id,name")
    .maybeSingle();

  if (error?.code === "23503") {
    throw new AppError(409, "This category is still in use. Reassign its products before deleting it.");
  }
  if (error) throw new AppError(400, "Could not delete category.");
  if (!data) throw new AppError(404, "Category not found.");

  res.json({ success: true, message: "Category deleted.", data });
}
