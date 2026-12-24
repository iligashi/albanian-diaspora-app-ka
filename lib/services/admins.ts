import "server-only"
import type { Types } from "mongoose"
import { User } from "../models"

/** An admin who has, or handled, a piece of support work. Inactive: can't sign in as an admin any more. */
export type AdminPerson = { id: string; name: string; active: boolean }

type PersonDoc = { _id: Types.ObjectId; firstName: string; lastName: string; role: string; status: string }

/** Looks up who the ids belong to; the returned function gives each one, or undefined for no id. */
export async function peopleById(ids: Array<Types.ObjectId | null | undefined>) {
  const wanted = ids.filter((id) => id != null)
  const people = wanted.length ? await User.find({ _id: { $in: wanted } }).select("firstName lastName role status").lean<PersonDoc[]>() : []
  const byId = new Map(people.map((p): [string, AdminPerson] => [p._id.toString(), { id: p._id.toString(), name: `${p.firstName} ${p.lastName}`, active: p.role === "admin" && p.status === "active" }]))
  return (id?: Types.ObjectId | null): AdminPerson | undefined => (id ? (byId.get(id.toString()) ?? { id: id.toString(), name: "A removed account", active: false }) : undefined)
}

/** Admins that work can be given to. */
export async function activeAdmins() {
  const admins = await User.find({ role: "admin", status: "active" }).select("firstName lastName").sort({ firstName: 1, lastName: 1 }).lean()
  return admins.map((a) => ({ id: a._id.toString(), name: `${a.firstName} ${a.lastName}` }))
}

/** The name of an admin with an active account, or null. */
export async function activeAdminName(id: string) {
  const admin = await User.findOne({ _id: id, role: "admin", status: "active" }).select("firstName lastName").lean()
  return admin && `${admin.firstName} ${admin.lastName}`
}
