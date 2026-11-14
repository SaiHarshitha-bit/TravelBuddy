const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const app = express();

// Allow your live Vercel frontend to connect
app.use(cors({
    origin: ['https://vercel.app', 'http://localhost:5173', 'http://localhost:3000'],
    credentials: true
}));
app.use(express.json());

const JWT_SECRET = process.env.JWT_SECRET || 'travelbuddy_super_secret_key_2026';

// 1. Connect to Database (Uses Render Environment Variable for security)
const MONGO_URI = process.env.MONGO_URI;

mongoose.connect(MONGO_URI)
    .then(() => console.log("✅ Success: Connected to Atlas"))
    .catch(err => console.log("❌ Database Error:", err));

// 2. User Schema
const userSchema = new mongoose.Schema({
    email: { type: String, required: true, unique: true },
    username: { type: String },
    password: { type: String, required: true },
    isAdmin: { type: Boolean, default: false },
    avatar: { type: String, default: "/images/default-avatar.png" },
    locationImage: { type: String, default: "/images/default-location.jpg" }
});

const User = mongoose.model('User', userSchema);

// 3. Health Check Route
app.get('/', (req, res) => {
    res.send("TravelBuddy Startup API is Live!");
});

// 4. GET all users
app.get('/users', async (req, res) => {
    try {
        const users = await User.find({}, 'email username');
        res.json(users);
    } catch (err) {
        res.status(500).json({ error: "Could not fetch users" });
    }
});

// 5. Signup Route
app.post('/api/auth/signup', async (req, res) => {
    try {
        const { email, password, username } = req.body;
        
        const existingUser = await User.findOne({ email });
        if (existingUser) {
            return res.status(400).json({ message: "User already exists" });
        }

        const hashedPassword = await bcrypt.hash(password, 10);
        
        const newUser = new User({ 
            email, 
            username: username || email.split('@')[0],
            password: hashedPassword,
            isAdmin: false,
            avatar: req.body.avatar || "/images/default-avatar.png",
            locationImage: req.body.locationImage || "/images/default-location.jpg"
        });
        
        await newUser.save();

        const token = jwt.sign(
            { userId: newUser._id, email: newUser.email },
            JWT_SECRET,
            { expiresIn: "7d" }
        );

        res.status(201).json({ 
            message: "Account created successfully",
            token,
            user: {
                _id: newUser._id,
                email: newUser.email,
                username: newUser.username,
                isAdmin: newUser.isAdmin
            }
        });
    } catch (err) {
        console.log(err);
        res.status(400).json({ message: "Signup failed" });
    }
});

// 6. Login Route
app.post('/api/auth/login', async (req, res) => {
    try {
        const { email, password } = req.body;

        const user = await User.findOne({ email });
        if (!user) {
            return res.status(400).json({ message: "User not found" });
        }

        const passwordMatch = await bcrypt.compare(password, user.password);
        if (!passwordMatch) {
            return res.status(400).json({ message: "Invalid password" });
        }

        const token = jwt.sign(
            { userId: user._id, email: user.email },
            JWT_SECRET,
            { expiresIn: '7d' }
        );

        res.json({ 
            message: "Login successful",
            token,
            user: {
                _id: user._id,
                email: user.email,
                username: user.username,
                isAdmin: user.isAdmin,
                avatar: user.avatar,
                locationImage: user.locationImage
            }
        });
    } catch (err) {
        console.log(err);
        res.status(500).json({ message: "Login failed" });
    }
});

// 7. Start Server for Render (Must use process.env.PORT and no 127.0.0.1)
const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
    console.log(`🚀 Server running on port ${PORT}`);
});
